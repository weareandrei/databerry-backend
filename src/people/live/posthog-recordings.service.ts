import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common'
import { and, eq, inArray } from 'drizzle-orm'
import { DataAccessService } from '../../billing/data-access.service'
import { ConnectionScopeService } from '../../connections/connection-scope'
import { DbService } from '../../db/db.module'
import { peopleIdentifiers } from '../../db/schema'
import { PosthogCredentialsService } from '../../posthog/connection/credentials'
import { PosthogApiClient, PosthogApiError, describePosthogError } from '../../posthog/posthog-api.client'
import { PeopleRepository } from '../people.repository'
import {
  fetchRecentRecordings,
  fetchRecordingEnabled,
  fetchRecordingEvents,
  fetchRecordingSources,
  fetchRecordingsForDistinctIds,
  isValidRecordingId,
  MAX_BLOB_KEYS_PER_REQUEST,
  type PersonRecording,
  type RecordingSource,
  type ReplayEvent,
} from './posthog-recordings'

/** Recordings listed per PostHog connection. */
const RECORDINGS_LIMIT = 30
/** Recordings read per connection for the people table's buttons. */
const PROJECT_RECORDINGS_LIMIT = 500
/** distinct_id lookups per database round-trip. */
const ID_CHUNK = 1000

/**
 * Why a person's recordings couldn't be listed, for the panel to explain:
 * the key can't read recordings, or PostHog failed.
 */
export type RecordingsProblem = 'missing_permission' | 'unavailable' | 'recording_off'

const RECORDING_OFF_MESSAGE =
  'Session recording is turned off in your PostHog project, so there’s nothing to show. ' +
  'Turn on “Record user sessions” in PostHog under Settings → Session replay.'

export interface RecordingsFailure {
  problem: RecordingsProblem
  /** What PostHog said, in words the user can act on. */
  message: string
}

/** Per person in a project: how many recordings, and the newest. */
export interface PersonRecordingsSummary {
  count: number
  latest: PersonRecording
}

/**
 * A person's PostHog session recordings, read live with the connection's
 * own key and played in the dashboard.
 *
 * Unlike the activity reads, a failure here never marks the connection
 * unhealthy: older keys often lack the `session_recording:read` scope, and
 * that must not flag a connection whose numbers load fine.
 */
@Injectable()
export class PosthogRecordingsService {
  private readonly logger = new Logger(PosthogRecordingsService.name)

  constructor(
    private readonly scope: ConnectionScopeService,
    private readonly credentials: PosthogCredentialsService,
    private readonly db: DbService,
    private readonly people: PeopleRepository,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  /** The person's recordings across their PostHog connections, newest first. */
  async listForPerson(
    userId: string,
    personId: string,
  ): Promise<{
    recordings: PersonRecording[]
    problem: RecordingsProblem | null
    message: string | null
    /** False when the person has no PostHog identity to look recordings up by. */
    linked: boolean
    /** Whether the project has a PostHog connection at all. */
    posthogConnected: boolean
  }> {
    const projectId = await this.projectOf(userId, personId)
    if (!(await this.isDataActive(userId))) {
      return { recordings: [], problem: null, message: null, linked: false, posthogConnected: false }
    }

    const idsByConnection = await this.distinctIdsByConnection(userId, personId, projectId)
    let failure: RecordingsFailure | null = null
    const perConnection = await Promise.all(
      [...idsByConnection].map(async ([connectionId, ids]) => {
        try {
          return await this.withClient(connectionId, client =>
            fetchRecordingsForDistinctIds(client, connectionId, ids, RECORDINGS_LIMIT),
          )
        } catch (err) {
          this.logger.warn(`Recordings list failed (connection=${connectionId}): ${String(err)}`)
          failure = failureOf(err, failure)
          return []
        }
      }),
    )
    const recordings = perConnection
      .flat()
      .sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime))
    let f = recordings.length ? null : (failure as RecordingsFailure | null)
    if (!recordings.length && !f && (await this.allRecordingOff([...idsByConnection.keys()]))) {
      f = { problem: 'recording_off', message: RECORDING_OFF_MESSAGE }
    }
    return {
      recordings,
      problem: f?.problem ?? null,
      message: f?.message ?? null,
      linked: idsByConnection.size > 0,
      posthogConnected:
        idsByConnection.size > 0 || (await this.posthogConnectionIds(userId, projectId)).length > 0,
    }
  }

  /**
   * Who in the project has recordings, from each PostHog connection's
   * latest ones. One PostHog query per connection, so the people table
   * can show a button on the right rows without asking per person.
   */
  async projectSummary(
    userId: string,
    projectId: string,
  ): Promise<{
    people: Record<string, PersonRecordingsSummary>
    problem: RecordingsProblem | null
    message: string | null
  }> {
    if (!(await this.isDataActive(userId))) return { people: {}, problem: null, message: null }
    const connections = await this.scope.resolveProjectConnections(userId, projectId, 'people')
    let failure: RecordingsFailure | null = null
    const recordings = (
      await Promise.all(
        connections
          .filter(c => c.type === 'posthog')
          .map(async c => {
            try {
              return await this.withClient(c.id, client =>
                fetchRecentRecordings(client, c.id, PROJECT_RECORDINGS_LIMIT),
              )
            } catch (err) {
              this.logger.warn(`Project recordings failed (connection=${c.id}): ${String(err)}`)
              failure = failureOf(err, failure)
              return []
            }
          }),
      )
    ).flat()

    const personByDid = await this.personsByDistinctId(
      userId,
      projectId,
      recordings.map(r => r.distinctId).filter(Boolean),
    )
    const people: Record<string, PersonRecordingsSummary> = {}
    for (const r of recordings) {
      const personId = personByDid.get(`${r.connectionId}:${r.distinctId}`)
      if (!personId) continue
      const entry = people[personId]
      if (!entry) people[personId] = { count: 1, latest: r }
      else {
        entry.count += 1
        if (Date.parse(r.startTime) > Date.parse(entry.latest.startTime)) entry.latest = r
      }
    }
    let f = failure as RecordingsFailure | null
    if (!recordings.length && !f) {
      const ids = connections.filter(c => c.type === 'posthog').map(c => c.id)
      if (await this.allRecordingOff(ids)) f = { problem: 'recording_off', message: RECORDING_OFF_MESSAGE }
    }
    return { people, problem: f?.problem ?? null, message: f?.message ?? null }
  }

  /** The blocks one recording is stored in. */
  async sources(
    userId: string,
    personId: string,
    connectionId: string,
    recordingId: string,
  ): Promise<{ sources: RecordingSource[]; maxBlobKeysPerRequest: number }> {
    await this.checkAccess(userId, personId, connectionId, recordingId)
    const sources = await this.read(connectionId, client => fetchRecordingSources(client, recordingId))
    return { sources, maxBlobKeysPerRequest: MAX_BLOB_KEYS_PER_REQUEST }
  }

  /** The rrweb events in blocks `start`…`end`. */
  async events(
    userId: string,
    personId: string,
    connectionId: string,
    recordingId: string,
    start: number,
    end: number,
  ): Promise<{ events: ReplayEvent[] }> {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end - start >= MAX_BLOB_KEYS_PER_REQUEST
    ) {
      throw new BadRequestException(`Ask for 1–${MAX_BLOB_KEYS_PER_REQUEST} blocks at a time`)
    }
    await this.checkAccess(userId, personId, connectionId, recordingId)
    const events = await this.read(connectionId, client =>
      fetchRecordingEvents(client, recordingId, start, end),
    )
    return { events }
  }

  /**
   * The person is the user's, and the connection is one of the person's
   * PostHog connections in their project. Which recording is read inside
   * that connection is the user's own choice: it is their PostHog project.
   */
  private async checkAccess(
    userId: string,
    personId: string,
    connectionId: string,
    recordingId: string,
  ): Promise<void> {
    if (!isValidRecordingId(recordingId)) throw new BadRequestException('Invalid recording id')
    const projectId = await this.projectOf(userId, personId)
    if (!(await this.isDataActive(userId))) throw new NotFoundException('Recording not found')
    const ids = await this.distinctIdsByConnection(userId, personId, projectId)
    if (!ids.has(connectionId)) throw new NotFoundException('Recording not found')
  }

  private async projectOf(userId: string, personId: string): Promise<string> {
    const { data, error } = await this.people.findIdById(userId, personId)
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Person not found')
    return (data as { project_id: string }).project_id
  }

  private async isDataActive(userId: string): Promise<boolean> {
    return this.dataAccess ? this.dataAccess.isActive(userId) : true
  }

  /** connection id → the person's distinct ids on it, for PostHog connections still in the project. */
  private async distinctIdsByConnection(
    userId: string,
    personId: string,
    projectId: string,
  ): Promise<Map<string, string[]>> {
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
    const inProject = new Set(await this.posthogConnectionIds(userId, projectId))
    const map = new Map<string, string[]>()
    for (const r of rows) {
      if (!r.connectionId || !inProject.has(r.connectionId)) continue
      map.set(r.connectionId, [...(map.get(r.connectionId) ?? []), r.externalId])
    }
    return map
  }

  /**
   * True when every one of these PostHog projects has session recording
   * turned off. A connection that can't be checked counts as "maybe on", so
   * we never blame the setting without PostHog saying so.
   */
  private async allRecordingOff(connectionIds: string[]): Promise<boolean> {
    if (connectionIds.length === 0) return false
    const states = await Promise.all(
      connectionIds.map(id =>
        this.withClient(id, fetchRecordingEnabled).catch((err: unknown) => {
          this.logger.warn(`Recording setting check failed (connection=${id}): ${String(err)}`)
          return null
        }),
      ),
    )
    return states.every(s => s === false)
  }

  private async posthogConnectionIds(userId: string, projectId: string): Promise<string[]> {
    const connections = await this.scope.resolveProjectConnections(userId, projectId, 'people')
    return connections.filter(c => c.type === 'posthog').map(c => c.id)
  }

  /** `connectionId:distinct_id` → person id, for the ids given. */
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
        .select({
          connectionId: peopleIdentifiers.connectionId,
          externalId: peopleIdentifiers.externalId,
          personId: peopleIdentifiers.personId,
        })
        .from(peopleIdentifiers)
        .where(
          and(
            eq(peopleIdentifiers.userId, userId),
            eq(peopleIdentifiers.projectId, projectId),
            eq(peopleIdentifiers.source, 'posthog'),
            inArray(peopleIdentifiers.externalId, unique.slice(i, i + ID_CHUNK)),
          ),
        )
      for (const r of rows) map.set(`${r.connectionId}:${r.externalId}`, r.personId)
    }
    return map
  }

  private async withClient<T>(
    connectionId: string,
    work: (client: PosthogApiClient) => Promise<T>,
  ): Promise<T> {
    const creds = await this.credentials.getCredentials(connectionId)
    if (!creds) throw new BadGatewayException('PostHog credentials are missing for this connection')
    return work(new PosthogApiClient(creds))
  }

  /** A read whose failure becomes a message the player can show. */
  private async read<T>(connectionId: string, work: (client: PosthogApiClient) => Promise<T>): Promise<T> {
    try {
      return await this.withClient(connectionId, work)
    } catch (err) {
      this.logger.warn(`Recording read failed (connection=${connectionId}): ${String(err)}`)
      if (problemOf(err) === 'missing_permission') {
        throw new BadGatewayException(
          'Your PostHog key can’t read recordings. Add the “Session recording: read” permission to it.',
        )
      }
      throw new BadGatewayException('Couldn’t load this recording from PostHog. Try again in a moment.')
    }
  }
}

/** The worse of two failures: a missing permission beats "PostHog failed". */
function failureOf(err: unknown, before: RecordingsFailure | null): RecordingsFailure {
  if (problemOf(err) === 'missing_permission') {
    return {
      problem: 'missing_permission',
      message:
        'Your PostHog key can’t read session recordings. Add the “Session recording: read” permission to it.',
    }
  }
  return before ?? { problem: 'unavailable', message: describePosthogError(err).message }
}

function problemOf(err: unknown): string | null {
  if (!(err instanceof PosthogApiError)) return null
  if (err.reason === 'missing_permission') return 'missing_permission'
  // A key without the scope can also be refused as "no access".
  if (err.status === 403) return 'missing_permission'
  return err.reason
}
