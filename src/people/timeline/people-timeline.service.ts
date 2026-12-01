import { BadRequestException, Injectable } from '@nestjs/common'
import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm'
import { DbService } from '../../db/db.module'
import { eventDefinitions, people, peopleEvents } from '../../db/schema'
import { timelineCategory, type TimelineCategory } from './timeline-category'

/** Most events one response carries; the UI says when a range has more. */
export const TIMELINE_EVENT_CAP = 20_000
/** Widest range one request may ask for. */
const MAX_RANGE_MS = 93 * 24 * 60 * 60 * 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface TimelineEvent {
  id: string
  /** ISO timestamp. */
  at: string
  personId: string
  key: string
  label: string
  source: string
  category: TimelineCategory
  /** Page path for visits and page-bound events. */
  path?: string
  /** Minor units, as the source reports it (Stripe cents). */
  amount?: number
  currency?: string
  /** Clicked element text / login method — a short extra line. */
  detail?: string
}

export interface TimelinePerson {
  id: string
  projectId: string
  displayName: string | null
  primaryEmail: string | null
  country: string | null
  initialSource: string | null
  lastSeenAt: string | null
  createdAt: string
  updatedAt: string
}

/**
 * Everything that happened in a project in a time window — page visits,
 * payments, sign-ups, custom events — from every synced connection, in
 * one ordered list plus the people involved. Backs the activity
 * timeline (days × time of day).
 */
@Injectable()
export class PeopleTimelineService {
  constructor(private readonly db: DbService) {}

  async getTimeline(userId: string, projectId: string, fromIso: string, toIso: string) {
    if (!UUID.test(projectId ?? '')) throw new BadRequestException('projectId must be a UUID')
    const from = new Date(fromIso)
    const to = new Date(toIso)
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) {
      throw new BadRequestException('from and to must be ISO timestamps with from < to')
    }
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
      throw new BadRequestException('The range can be at most 93 days')
    }

    const db = this.db.get()
    // `user_id` on every filter: this connection bypasses RLS.
    const rows = await db
      .select({
        id: peopleEvents.id,
        at: peopleEvents.occurredAt,
        personId: peopleEvents.personId,
        properties: peopleEvents.properties,
        key: eventDefinitions.eventKey,
        label: eventDefinitions.displayName,
        source: eventDefinitions.source,
      })
      .from(peopleEvents)
      .innerJoin(eventDefinitions, eq(eventDefinitions.id, peopleEvents.eventDefinitionId))
      .where(
        and(
          eq(peopleEvents.userId, userId),
          eq(peopleEvents.projectId, projectId),
          gte(peopleEvents.occurredAt, from.toISOString()),
          lt(peopleEvents.occurredAt, to.toISOString()),
        ),
      )
      .orderBy(asc(peopleEvents.occurredAt))
      .limit(TIMELINE_EVENT_CAP + 1)

    const truncated = rows.length > TIMELINE_EVENT_CAP
    const events = rows.slice(0, TIMELINE_EVENT_CAP).map(toTimelineEvent)

    const personIds = [...new Set(events.map(e => e.personId))]
    const persons = personIds.length
      ? await db
          .select()
          .from(people)
          .where(and(eq(people.userId, userId), inArray(people.id, personIds)))
      : []

    return {
      events,
      people: persons.map(
        (p): TimelinePerson => ({
          id: p.id,
          projectId: p.projectId,
          displayName: p.displayName,
          primaryEmail: p.primaryEmail,
          country: p.country,
          initialSource: p.initialSource,
          lastSeenAt: p.lastSeenAt,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        }),
      ),
      truncated,
    }
  }
}

export function toTimelineEvent(row: {
  id: string
  at: string
  personId: string
  properties: Record<string, unknown> | null
  key: string
  label: string | null
  source: string
}): TimelineEvent {
  const props = row.properties ?? {}
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const event: TimelineEvent = {
    id: row.id,
    at: new Date(row.at).toISOString(),
    personId: row.personId,
    key: row.key,
    label: row.label ?? row.key,
    source: row.source,
    category: timelineCategory(row.key),
  }
  const path = str(props.path)
  if (path) event.path = path
  if (typeof props.amount === 'number') event.amount = props.amount
  const currency = str(props.currency)
  if (currency) event.currency = currency
  const detail = str(props.elementText) ?? str(props.method)
  if (detail) event.detail = detail
  return event
}
