import { BadRequestException, Injectable } from '@nestjs/common'
import { and, asc, eq, gte, inArray, lt, ne } from 'drizzle-orm'
import { DbService } from '../../db/db.module'
import { eventDefinitions, people, peopleEvents } from '../../db/schema'
import { PosthogActivityService } from '../live/posthog-activity.service'
import { toTimelineEvent, type TimelineEvent } from './timeline-event'

export { toTimelineEvent, type TimelineEvent }

/** Most events one response carries; the UI says when a range has more. */
export const TIMELINE_EVENT_CAP = 20_000
/** Widest range one request may ask for. */
const MAX_RANGE_MS = 93 * 24 * 60 * 60 * 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
 * payments, sign-ups, custom events — in one ordered list plus the people
 * involved. Backs the activity timeline (days × time of day).
 *
 * Stripe events come from what the people sync stored; PostHog events are
 * read from PostHog live for the window (see `PosthogActivityService`).
 */
@Injectable()
export class PeopleTimelineService {
  constructor(
    private readonly db: DbService,
    private readonly posthog: PosthogActivityService,
  ) {}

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
    const storedQuery = db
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
          // PostHog events once copied here are read live now.
          ne(eventDefinitions.source, 'posthog'),
        ),
      )
      .orderBy(asc(peopleEvents.occurredAt))
      .limit(TIMELINE_EVENT_CAP + 1)
    const [stored, { events: posthogEvents, truncated: posthogTruncated }] = await Promise.all([
      storedQuery,
      this.posthog.eventsInRange(userId, projectId, from, to, TIMELINE_EVENT_CAP),
    ])

    const all = [
      ...stored.map(toTimelineEvent),
      ...posthogEvents.map(e =>
        toTimelineEvent({
          id: e.id,
          at: e.occurredAt,
          personId: e.personId,
          properties: e.properties,
          key: e.eventKey,
          label: e.label,
          source: 'posthog',
        }),
      ),
    ].sort((a, b) => a.at.localeCompare(b.at))
    const truncated =
      posthogTruncated || stored.length > TIMELINE_EVENT_CAP || all.length > TIMELINE_EVENT_CAP
    const events = all.slice(0, TIMELINE_EVENT_CAP)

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
