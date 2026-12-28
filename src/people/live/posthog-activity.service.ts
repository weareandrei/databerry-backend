import { BadGatewayException, Injectable, Logger, Optional } from '@nestjs/common'
import { DataAccessService } from '../../billing/data-access.service'
import { and, eq, inArray } from 'drizzle-orm'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import { ConnectionScopeService } from '../../connections/connection-scope'
import { DbService } from '../../db/db.module'
import { peopleIdentifiers } from '../../db/schema'
import { PosthogCredentialsService } from '../../posthog/connection/credentials'
import { PosthogApiClient } from '../../posthog/posthog-api.client'
import {
  attach,
  fetchPosthogEventsForPerson,
  fetchPosthogEventsInRange,
  type PersonPosthogEvent,
} from './posthog-live-events'

/** Identifier lookups per database round-trip. */
const ID_CHUNK = 1000

/**
 * Reads a project's PostHog events live and labels each with its person.
 *
 * The labelling uses what the people sync stores: each person's PostHog
 * distinct_ids. An event whose distinct_id isn't one of them (a visitor
 * PostHog hasn't made a person of yet) is left out, as before.
 *
 * If PostHog fails, the request fails — a timeline silently missing every
 * visit would read as "nobody came".
 */
@Injectable()
export class PosthogActivityService {
  private readonly logger = new Logger(PosthogActivityService.name)

  constructor(
    private readonly scope: ConnectionScopeService,
    private readonly credentials: PosthogCredentialsService,
    private readonly health: ConnectionHealthService,
    private readonly db: DbService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  /** Paid-only: a paused account gets what's stored, nothing read live. */
  private async isDataActive(userId: string): Promise<boolean> {
    return this.dataAccess ? this.dataAccess.isActive(userId) : true
  }

  /**
   * Every person's PostHog events in `[from, to)`, oldest first. `limit` is
   * per PostHog connection; `truncated` says a connection had more.
   */
  async eventsInRange(
    userId: string,
    projectId: string,
    from: Date,
    to: Date,
    limit: number,
  ): Promise<{ events: PersonPosthogEvent[]; truncated: boolean }> {
    if (!(await this.isDataActive(userId))) return { events: [], truncated: false }
    const connections = await this.posthogConnections(userId, projectId)
    const perConnection = await Promise.all(
      connections.map(async connectionId => {
        const raw = await this.call(connectionId, client =>
          fetchPosthogEventsInRange(client, connectionId, from, to, limit + 1),
        )
        const truncated = raw.length > limit
        const kept = raw.slice(0, limit)
        const personByDid = await this.personsByDistinctId(
          userId,
          projectId,
          kept.map(e => e.distinctId),
        )
        return { events: attach(kept, personByDid, connectionId), truncated }
      }),
    )
    return {
      events: perConnection.flatMap(c => c.events),
      truncated: perConnection.some(c => c.truncated),
    }
  }

  /**
   * One person's latest PostHog events, newest first, at most `limit` per
   * connection. Connections in `skip` (already stored in Databerry) aren't read.
   */
  async eventsForPerson(
    userId: string,
    projectId: string,
    personId: string,
    limit: number,
    skip: ReadonlySet<string> = new Set(),
  ): Promise<PersonPosthogEvent[]> {
    if (!(await this.isDataActive(userId))) return []
    const rows = await this.db
      .get()
      .select({
        connectionId: peopleIdentifiers.connectionId,
        externalId: peopleIdentifiers.externalId,
      })
      .from(peopleIdentifiers)
      .where(
        and(
          eq(peopleIdentifiers.userId, userId),
          eq(peopleIdentifiers.personId, personId),
          eq(peopleIdentifiers.source, 'posthog'),
        ),
      )
    // Only connections still in the project: one moved elsewhere (or
    // removed) is no longer this project's data.
    const inProject = new Set(await this.posthogConnections(userId, projectId))
    const idsByConnection = new Map<string, string[]>()
    for (const r of rows) {
      if (!r.connectionId || !inProject.has(r.connectionId) || skip.has(r.connectionId)) continue
      idsByConnection.set(r.connectionId, [
        ...(idsByConnection.get(r.connectionId) ?? []),
        r.externalId,
      ])
    }

    const perConnection = await Promise.all(
      [...idsByConnection].map(async ([connectionId, ids]) => {
        const raw = await this.call(connectionId, client =>
          fetchPosthogEventsForPerson(client, connectionId, ids, limit),
        )
        return raw.map(e => ({ ...e, personId, connectionId }))
      }),
    )
    return perConnection.flat()
  }

  private async posthogConnections(userId: string, projectId: string): Promise<string[]> {
    const connections = await this.scope.resolveProjectConnections(userId, projectId, 'people')
    return connections.filter(c => c.type === 'posthog').map(c => c.id)
  }

  /** Run a PostHog request, recording the outcome on the connection's health. */
  private async call<T>(
    connectionId: string,
    work: (client: PosthogApiClient) => Promise<T>,
  ): Promise<T> {
    const creds = await this.credentials.getCredentials(connectionId)
    if (!creds) throw new BadGatewayException('PostHog credentials are missing for this connection')
    try {
      const value = await work(new PosthogApiClient(creds))
      await this.health.markOk(connectionId)
      return value
    } catch (err) {
      this.logger.warn(`PostHog activity read failed (connection=${connectionId}): ${String(err)}`)
      await this.health.markFailure(connectionId, err)
      throw new BadGatewayException('Couldn’t load activity from PostHog. Try again in a moment.')
    }
  }

  /** distinct_id → person id, for the ids given (unknown ids are absent). */
  private async personsByDistinctId(
    userId: string,
    projectId: string,
    distinctIds: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(distinctIds)]
    const map = new Map<string, string>()
    for (let i = 0; i < unique.length; i += ID_CHUNK) {
      const rows = await this.db
        .get()
        .select({ externalId: peopleIdentifiers.externalId, personId: peopleIdentifiers.personId })
        .from(peopleIdentifiers)
        .where(
          and(
            eq(peopleIdentifiers.userId, userId),
            eq(peopleIdentifiers.projectId, projectId),
            eq(peopleIdentifiers.source, 'posthog'),
            inArray(peopleIdentifiers.externalId, unique.slice(i, i + ID_CHUNK)),
          ),
        )
      for (const r of rows) map.set(r.externalId, r.personId)
    }
    return map
  }
}
