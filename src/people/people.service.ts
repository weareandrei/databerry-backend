import { Injectable, Logger, NotFoundException } from '@nestjs/common'
import { PosthogActivityService } from './live/posthog-activity.service'
import { PeopleActivityService } from './activity/people-activity.service'
import { summarizeActivity } from './activity/summarize-activity'

/** Raw PostHog events read live for one person; summarised into far fewer rows. */
const LIVE_PERSON_EVENTS = 2000

/** `?limit=` as given (a typo reads as the default), 1–500. */
function clampLimit(limit: number | undefined): number {
  const n = limit !== undefined && Number.isFinite(limit) ? Math.floor(limit) : 100
  return Math.min(Math.max(n, 1), 500)
}
import { PeopleRepository } from './people.repository'

/**
 * Read-side service for the cross-platform people graph (Phase 1).
 *
 * Pure reads for now — population (matching/bridging) and event
 * ingestion land in later phases. Every query is scoped by
 * `user_id` so the service-role client (which bypasses RLS) still
 * can't leak one customer's people to another. Callers pass the
 * authenticated `userId` from `req.authUser.id`.
 *
 * snake_case → camelCase mapping happens at this boundary so the
 * controller / frontend never see raw column names.
 */
@Injectable()
export class PeopleService {
  private readonly logger = new Logger(PeopleService.name)

  constructor(
    private readonly peopleRepository: PeopleRepository,
    private readonly posthogActivity: PosthogActivityService,
    private readonly activity: PeopleActivityService,
  ) {}

  /**
   * List people in a project. Newest-first. `limit` caps the page
   * (default 100) — the funnel/people UI paginates; we never want
   * to ship 50k rows in one response. `search` does a cheap email /
   * name prefix match when present.
   */
  async listPeople(
    userId: string,
    projectId: string,
    opts: { limit?: number; search?: string } = {},
  ) {
    const limit = clampLimit(opts.limit)
    const search =
      opts.search && opts.search.trim() ? `%${opts.search.trim()}%` : undefined

    const { data, error } = await this.peopleRepository.listByProject(userId, projectId, {
      limit,
      search,
    })
    if (error) throw new Error(error.message)
    return (data ?? []).map(this.toPersonCamel)
  }

  /**
   * One person + their full identifier list. 404 if the person
   * doesn't exist OR belongs to another user (we don't distinguish —
   * leaking "this id exists but isn't yours" is itself a small
   * information leak).
   */
  async getPerson(userId: string, personId: string) {
    const { data: person, error } = await this.peopleRepository.findById(userId, personId)

    if (error) throw new Error(error.message)
    if (!person) throw new NotFoundException('Person not found')

    const { data: identifiers, error: idErr } =
      await this.peopleRepository.findIdentifiersByPersonId(userId, personId)

    if (idErr) throw new Error(idErr.message)

    return {
      ...this.toPersonCamel(person),
      identifiers: (identifiers ?? []).map(this.toIdentifierCamel),
    }
  }

  /**
   * A person's event timeline, newest-first: stored Stripe events, plus
   * their PostHog activity as visits (`$visit`, pages packed in
   * `properties.steps`) and custom events. Active, identified people's
   * PostHog activity comes from Databerry's own copy (`activity/`); anyone
   * else's is read live and summarised the same way. Each side up to
   * `limit` (default 100). The oldest PostHog row carries
   * `properties.moreBefore` when older activity wasn't read.
   */
  async getPersonEvents(
    userId: string,
    personId: string,
    opts: { limit?: number } = {},
  ) {
    const limit = clampLimit(opts.limit)

    // Verify ownership first — a person from another user must 404
    // before we hand back any events.
    const { data: person, error: pErr } = await this.peopleRepository.findIdById(
      userId,
      personId,
    )
    if (pErr) throw new Error(pErr.message)
    if (!person) throw new NotFoundException('Person not found')
    const projectId = (person as { project_id: string }).project_id

    const [{ data, error }, stored] = await Promise.all([
      this.peopleRepository.findEventsByPersonId(userId, personId, limit),
      this.activity.readForPerson(userId, personId, limit),
    ])
    if (error) throw new Error(error.message)
    if (stored.rows.length >= limit) {
      const oldest = stored.rows[stored.rows.length - 1]
      oldest.properties = { ...oldest.properties, moreBefore: true }
    }

    const live = await this.posthogActivity.eventsForPerson(
      userId,
      projectId,
      personId,
      LIVE_PERSON_EVENTS,
      new Set(stored.connectionIds),
    )
    const liveByConnection = new Map<string, typeof live>()
    for (const e of live) {
      const list = liveByConnection.get(e.connectionId)
      if (list) list.push(e)
      else liveByConnection.set(e.connectionId, [e])
    }
    const liveRows = [...liveByConnection].flatMap(([connectionId, events]) => {
      const rows = summarizeActivity(events)
        .slice(0, limit)
        .map(r => ({
          id: `${connectionId}:${r.activityKey}`,
          connectionId,
          occurredAt: r.occurredAt,
          eventKey: r.eventKey,
          label: r.label,
          properties: r.endedAt ? { ...r.properties, endedAt: r.endedAt } : r.properties,
        }))
      // PostHog had more than was read: older activity is missing.
      if (events.length >= LIVE_PERSON_EVENTS && rows.length > 0) {
        const oldest = rows[rows.length - 1]
        oldest.properties = { ...oldest.properties, moreBefore: true }
      }
      return rows
    })

    return [
      ...(data ?? []).map(this.toEventCamel),
      ...[...stored.rows, ...liveRows].map(r => ({
        id: r.id,
        occurredAt: r.occurredAt,
        properties: r.properties,
        sourceEventId: r.id,
        connectionId: r.connectionId,
        eventKey: r.eventKey,
        eventLabel: r.label,
        source: 'posthog',
      })),
    ]
      // Not cut to `limit` as a whole: a busy visitor's visits must not
      // push their (few) payments off the list. Each side is limited.
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
  }

  // ── snake → camel mappers ─────────────────────────────────────

  private toPersonCamel = (row: Record<string, unknown>) => ({
    id: row.id as string,
    projectId: row.project_id as string,
    displayName: (row.display_name as string | null) ?? null,
    primaryEmail: (row.primary_email as string | null) ?? null,
    // Overview "People" table attributes (filled by the matcher from
    // each platform). All nullable — "—" in the UI when unresolved.
    country: (row.country as string | null) ?? null,
    initialSource: (row.initial_source as string | null) ?? null,
    lastSeenAt: (row.last_seen_at as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  })

  private toIdentifierCamel = (row: Record<string, unknown>) => ({
    id: row.id as string,
    source: row.source as string,
    externalId: row.external_id as string,
    connectionId: (row.connection_id as string | null) ?? null,
    createdAt: row.created_at as string,
    lastSeenAt: row.last_seen_at as string,
  })

  private toEventCamel = (row: Record<string, unknown>) => {
    // Supabase returns the joined definition as a nested object (or
    // array, depending on the relationship inference). Normalise to a
    // flat shape the frontend can render directly.
    const defRaw = row.event_definitions as
      | { event_key?: string; display_name?: string | null; source?: string }
      | { event_key?: string; display_name?: string | null; source?: string }[]
      | null
    const def = Array.isArray(defRaw) ? defRaw[0] : defRaw
    return {
      id: row.id as string,
      occurredAt: row.occurred_at as string,
      properties: (row.properties as Record<string, unknown>) ?? {},
      sourceEventId: row.source_event_id as string,
      connectionId: (row.connection_id as string | null) ?? null,
      eventKey: def?.event_key ?? null,
      eventLabel: def?.display_name ?? def?.event_key ?? null,
      source: def?.source ?? null,
    }
  }
}
