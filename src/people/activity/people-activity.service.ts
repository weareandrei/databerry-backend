import { Injectable, Logger } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { CronLockService } from '../../common/cron-lock.service'
import { isMissingSchemaError, warnOnce } from '../../common/schema-compat'
import { PosthogApiClient } from '../../posthog/posthog-api.client'
import { fetchPosthogEventsForIdsSince, type LivePosthogEvent } from '../live/posthog-live-events'
import {
  mergeVisits,
  summarizeActivity,
  type ActivityRow,
} from './summarize-activity'
import {
  PeopleActivityRepository,
  type PeopleActivityDbRow,
  type PeopleActivityStateRow,
} from './people-activity.repository'

const DAY_MS = 24 * 60 * 60 * 1000
/** Who is stored: identified people seen within this long. */
export const ACTIVE_WINDOW_MS = 30 * DAY_MS
/** How far back each stored person goes. */
export const HISTORY_MS = 182 * DAY_MS
/** Re-read this much before `synced_until`, so a visit still going at the last sync is completed. */
const OVERLAP_MS = 60 * 60 * 1000
/** People per PostHog query. */
const PEOPLE_PER_QUERY = 25
/** Rows per PostHog query page. */
const PAGE_ROWS = 5000
/** Pages read for one group of people in one run; the rest waits for the next run. */
const MAX_PAGES_PER_GROUP = 10
/**
 * PostHog queries one refresh may spend. Its /query limit is 240 a minute and
 * 2,400 an hour per project, shared with the dashboards; a refresh runs at
 * most every 5 minutes, so this keeps well under it.
 */
const MAX_QUERIES_PER_REFRESH = 30
const PEOPLE_PAGE = 1000
const WRITE_CHUNK = 500

interface ActivePerson {
  personId: string
  distinctIds: string[]
}

/** One stored or live row, ready for the person dialog. */
export interface PersonActivityRow {
  id: string
  connectionId: string
  occurredAt: string
  eventKey: string
  label: string
  properties: Record<string, unknown>
}

/**
 * Databerry's own copy of recent activity, for the people looked at most.
 *
 * Kept: identified people (an email, or a Stripe customer) seen in the last
 * 30 days — up to 6 months of their history each, summarised into visits
 * and custom events (see `summarize-activity.ts`). Their dialog then opens
 * without asking PostHog. Everyone else is read live, as before.
 *
 * Filled after each PostHog people sync (which runs while the People page
 * is open, at most every 5 minutes); trimmed nightly.
 *
 * Until `scripts/2026-12-people-activity.sql` is applied, nothing is stored
 * and every dialog reads live.
 */
@Injectable()
export class PeopleActivityService {
  private readonly logger = new Logger(PeopleActivityService.name)

  constructor(
    private readonly repo: PeopleActivityRepository,
    private readonly cronLock: CronLockService,
  ) {}

  // ── Filling ─────────────────────────────────────────────────────────────

  /** Brings stored activity for one PostHog connection up to date. Never throws. */
  async refresh(
    client: PosthogApiClient,
    connectionId: string,
    userId: string,
    projectId: string,
  ): Promise<void> {
    try {
      await this.refreshOrThrow(client, connectionId, userId, projectId)
    } catch (err) {
      if (this.isMissingSchema(err)) return
      this.logger.warn(`activity refresh failed (connection=${connectionId}): ${String(err)}`)
    }
  }

  private async refreshOrThrow(
    client: PosthogApiClient,
    connectionId: string,
    userId: string,
    projectId: string,
  ): Promise<void> {
    const now = Date.now()
    const people = await this.activePeople(userId, projectId, connectionId, now)
    if (people.length === 0) return

    const states = new Map<string, PeopleActivityStateRow>()
    for (let i = 0; i < people.length; i += WRITE_CHUNK) {
      const { data, error } = await this.repo.findStates(
        connectionId,
        people.slice(i, i + WRITE_CHUNK).map(p => p.personId),
      )
      if (error) throw error
      for (const s of (data ?? []) as PeopleActivityStateRow[]) states.set(s.person_id, s)
    }

    // Least up to date first, so new people and long-unread ones go before
    // a quick top-up; people with a similar start share a query.
    const fromOf = (p: ActivePerson) => {
      const state = states.get(p.personId)
      return state ? Date.parse(state.synced_until) - OVERLAP_MS : now - HISTORY_MS
    }
    const ordered = [...people].sort((a, b) => fromOf(a) - fromOf(b))

    let budget = MAX_QUERIES_PER_REFRESH
    for (let i = 0; i < ordered.length && budget > 0; i += PEOPLE_PER_QUERY) {
      const group = ordered.slice(i, i + PEOPLE_PER_QUERY)
      const from = Math.min(...group.map(fromOf))
      const { events, readUntil, queries } = await this.readGroup(client, group, from, now, budget)
      budget -= queries
      await this.store(connectionId, userId, projectId, group, events)
      await this.saveStates(
        group.map(p => ({
          person_id: p.personId,
          connection_id: connectionId,
          user_id: userId,
          history_from: states.get(p.personId)?.history_from ?? new Date(now - HISTORY_MS).toISOString(),
          // A group read only part-way stays behind, and goes first next time.
          synced_until: new Date(Math.max(readUntil, Date.parse(states.get(p.personId)?.synced_until ?? '') || 0)).toISOString(),
        })),
      )
    }
  }

  /** Identified people of the project seen in the last 30 days, with their distinct_ids on this connection. */
  private async activePeople(
    userId: string,
    projectId: string,
    connectionId: string,
    now: number,
  ): Promise<ActivePerson[]> {
    const since = new Date(now - ACTIVE_WINDOW_MS).toISOString()
    const out: ActivePerson[] = []
    for (let from = 0; ; from += PEOPLE_PAGE) {
      const { data, error } = await this.repo.findRecentPeople(userId, projectId, since, from, from + PEOPLE_PAGE - 1)
      if (error) throw error
      const rows = (data ?? []) as {
        id: string
        primary_email: string | null
        people_identifiers: { source: string; external_id: string; connection_id: string | null }[] | null
      }[]
      for (const row of rows) {
        const ids = row.people_identifiers ?? []
        const identified = !!row.primary_email || ids.some(i => i.source === 'stripe' || i.source === 'email')
        const distinctIds = ids
          .filter(i => i.source === 'posthog' && i.connection_id === connectionId)
          .map(i => i.external_id)
        if (identified && distinctIds.length > 0) out.push({ personId: row.id, distinctIds })
      }
      if (rows.length < PEOPLE_PAGE) return out
    }
  }

  /** Reads a group's events from `from`, page by page, within the budget. */
  private async readGroup(
    client: PosthogApiClient,
    group: ActivePerson[],
    from: number,
    now: number,
    budget: number,
  ): Promise<{ events: LivePosthogEvent[]; readUntil: number; queries: number }> {
    const ids = group.flatMap(p => p.distinctIds)
    const events: LivePosthogEvent[] = []
    let cursor = from
    let queries = 0
    while (queries < Math.min(budget, MAX_PAGES_PER_GROUP)) {
      const page = await fetchPosthogEventsForIdsSince(client, ids, new Date(cursor), PAGE_ROWS)
      queries++
      events.push(...page)
      if (page.length < PAGE_ROWS) return { events, readUntil: now, queries }
      const last = Date.parse(page[page.length - 1].occurredAt)
      // Next page starts at the last timestamp; a page of one instant moves past it.
      cursor = last > cursor ? last : last + 1
    }
    // Out of pages: stored up to where reading stopped.
    return { events, readUntil: cursor, queries }
  }

  private async store(
    connectionId: string,
    userId: string,
    projectId: string,
    group: ActivePerson[],
    events: LivePosthogEvent[],
  ): Promise<void> {
    if (events.length === 0) return
    const personByDid = new Map<string, string>()
    for (const p of group) for (const did of p.distinctIds) personByDid.set(did, p.personId)

    const rows = new Map<string, ActivityRow>()
    for (const r of summarizeActivity(dedupe(events))) rows.set(r.activityKey, r)

    // Visits already stored: keep their earlier pages.
    const visitKeys = [...rows.values()].filter(r => r.kind === 'visit').map(r => r.activityKey)
    for (let i = 0; i < visitKeys.length; i += WRITE_CHUNK) {
      const { data, error } = await this.repo.findByKeys(connectionId, visitKeys.slice(i, i + WRITE_CHUNK))
      if (error) throw error
      for (const s of (data ?? []) as Pick<PeopleActivityDbRow, 'activity_key' | 'occurred_at' | 'ended_at' | 'properties'>[]) {
        const fresh = rows.get(s.activity_key)!
        rows.set(
          s.activity_key,
          mergeVisits(
            { ...fresh, occurredAt: s.occurred_at, endedAt: s.ended_at, properties: s.properties },
            fresh,
          ),
        )
      }
    }

    const dbRows: PeopleActivityDbRow[] = []
    for (const r of rows.values()) {
      const personId = personByDid.get(r.distinctId)
      if (!personId) continue
      dbRows.push({
        user_id: userId,
        project_id: projectId,
        person_id: personId,
        connection_id: connectionId,
        activity_key: r.activityKey,
        kind: r.kind,
        occurred_at: r.occurredAt,
        ended_at: r.endedAt,
        event_key: r.eventKey,
        label: r.label,
        properties: r.properties,
      })
    }
    for (let i = 0; i < dbRows.length; i += WRITE_CHUNK) {
      const { error } = await this.repo.upsertActivity(dbRows.slice(i, i + WRITE_CHUNK))
      if (error) throw error
    }
  }

  private async saveStates(rows: PeopleActivityStateRow[]): Promise<void> {
    const { error } = await this.repo.upsertStates(rows)
    if (error) throw error
  }

  // ── Reading ─────────────────────────────────────────────────────────────

  /**
   * The person's stored activity, for the connections they're stored on.
   * `connectionIds` lists those connections; read the rest live.
   * Empty (and nothing stored) when the script isn't applied.
   */
  async readForPerson(
    userId: string,
    personId: string,
    limit: number,
  ): Promise<{ connectionIds: string[]; rows: PersonActivityRow[] }> {
    const empty = { connectionIds: [], rows: [] }
    const { data: states, error } = await this.repo.findStatesForPerson(userId, personId)
    if (error) {
      if (!this.isMissingSchema(error)) this.logger.warn(`readForPerson state failed: ${error.message}`)
      return empty
    }
    const connectionIds = ((states ?? []) as { connection_id: string }[]).map(s => s.connection_id)
    if (connectionIds.length === 0) return empty

    const { data, error: rowsError } = await this.repo.findForPerson(userId, personId, connectionIds, limit)
    if (rowsError) {
      this.logger.warn(`readForPerson failed (person=${personId}): ${rowsError.message}`)
      return empty
    }
    return {
      connectionIds,
      rows: ((data ?? []) as Omit<PeopleActivityDbRow, 'user_id' | 'project_id' | 'person_id'>[]).map(r => ({
        id: `${r.connection_id}:${r.activity_key}`,
        connectionId: r.connection_id,
        occurredAt: new Date(r.occurred_at).toISOString(),
        eventKey: r.event_key,
        label: r.label,
        properties: r.ended_at ? { ...r.properties, endedAt: new Date(r.ended_at).toISOString() } : r.properties,
      })),
    }
  }

  // ── Trimming ────────────────────────────────────────────────────────────

  /** Nightly: drop people who went quiet for 30 days, and anything older than 6 months. */
  @Cron('0 20 3 * * *')
  async trim(): Promise<void> {
    await this.cronLock.runExclusive('people-activity-trim', 30 * 60, () => this.trimNow())
  }

  async trimNow(now = Date.now()): Promise<void> {
    try {
      const quietSince = new Date(now - ACTIVE_WINDOW_MS).toISOString()
      let dropped = 0
      for (;;) {
        const { data, error } = await this.repo.findQuietStates(quietSince, WRITE_CHUNK)
        if (error) throw error
        const personIds = [...new Set(((data ?? []) as { person_id: string }[]).map(r => r.person_id))]
        if (personIds.length === 0) break
        const del = await this.repo.deleteForPeople(personIds)
        if (del.error) throw del.error
        const delStates = await this.repo.deleteStatesForPeople(personIds)
        if (delStates.error) throw delStates.error
        dropped += personIds.length
      }

      const cutoff = new Date(now - HISTORY_MS).toISOString()
      const old = await this.repo.deleteOlderThan(cutoff)
      if (old.error) throw old.error
      const raised = await this.repo.raiseHistoryFrom(cutoff)
      if (raised.error) throw raised.error
      this.logger.log(`people activity trimmed: ${dropped} quiet people dropped`)
    } catch (err) {
      if (this.isMissingSchema(err)) return
      this.logger.warn(`people activity trim failed: ${String(err)}`)
    }
  }

  private isMissingSchema(err: unknown): boolean {
    if (!isMissingSchemaError(err as { code?: string })) return false
    warnOnce(
      this.logger,
      'people_activity',
      'people_activity tables are missing — every person is read live from PostHog. ' +
        'Apply scripts/2026-12-people-activity.sql.',
    )
    return true
  }
}

/** Pages overlap at their edges: one event, once. */
function dedupe(events: LivePosthogEvent[]): LivePosthogEvent[] {
  const seen = new Set<string>()
  return events.filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true)))
}
