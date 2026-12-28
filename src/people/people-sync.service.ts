import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common'
import { DataAccessService } from '../billing/data-access.service'
import { JobsService } from '../jobs/jobs.service'
import { QUEUES, type PeopleSyncJob } from '../jobs/queues'
import { ConnectionsRepository } from '../connections/connections.repository'
import { ConnectionHealthService } from '../connections/connection-health.service'
import { describeConnectionError, type ConnectionErrorKind } from '../connections/connection-health'
import { ConnectionScopeService } from '../connections/connection-scope'
import { PeopleRepository } from './people.repository'
import { PeopleSyncStatus } from './sync-status'
import { StripeSync } from './sync-connectors/stripe.sync'
import { PosthogSync } from './sync-connectors/posthog.sync'

type ConnectionPeopleSyncResult = {
  connectionId: string
  source: string
  processed: number
  /** Safe, user-readable reason (never the provider's raw response). */
  error?: string
  /** What the failure means for the user: reconnect, finish setup, or retry later. */
  errorKind?: ConnectionErrorKind
}

type ProjectPeopleSyncResult = {
  processed: number
  connections: ConnectionPeopleSyncResult[]
  /** True when the sync outlived the request; it keeps running in the background. */
  inProgress?: boolean
}

/** How long `POST /people/sync` waits for its job before answering "still running". */
const SYNC_NOW_WAIT_MS = 90_000

type UserConnection = {
  id: string
  type: string
}

/**
 * Orchestrates pulling people from connected platforms (Stripe,
 * PostHog, …) into the project's people index. Routes each
 * connection to the right platform sync by `type`.
 */
@Injectable()
export class PeopleSyncService {
  private readonly logger = new Logger(PeopleSyncService.name)

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly peopleRepository: PeopleRepository,
    private readonly stripeSync: StripeSync,
    private readonly posthogSync: PosthogSync,
    private readonly health: ConnectionHealthService,
    private readonly scope: ConnectionScopeService,
    private readonly jobs: JobsService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {
    // Every project sync runs as a `people-sync` job keyed by user+project:
    // one at a time per project across all instances, retried on failure,
    // and not lost on a deploy.
    jobs.register<PeopleSyncJob>(QUEUES.peopleSync, async ({ userId, projectId }) => {
      // Paid-only: no new people for a paused account (queued before it paused).
      if (!(await this.isDataActive(userId))) {
        this.logger.log(`people-sync skipped  project=${projectId}  (account data paused)`)
        return { processed: 0, connections: [] } satisfies ProjectPeopleSyncResult
      }
      return this.syncPeopleForProject(userId, projectId)
    })
  }

  private async isDataActive(userId: string): Promise<boolean> {
    return this.dataAccess ? this.dataAccess.isActive(userId) : true
  }

  /**
   * Latest `connection_sync_state.last_synced_at` across the project's
   * people-source connections — the People page's "User list updated … ago".
   * Says nothing about charts / totals, which are fetched live. Null when
   * nothing has synced yet.
   */
  async getLastSyncedAtForProject(
    userId: string,
    projectId: string,
  ): Promise<string | null> {
    const { data: stateRows, error } =
      await this.peopleRepository.findSyncStateByProject(userId, projectId)
    if (error) throw new Error(error.message)

    let latest: string | null = null
    for (const row of (stateRows ?? []) as { last_synced_at: string | null }[]) {
      const syncedAt = row.last_synced_at
      if (!syncedAt) continue
      if (!latest || Date.parse(syncedAt) > Date.parse(latest)) {
        latest = syncedAt
      }
    }
    return latest
  }

  /** True while a sync for this project is waiting or running. */
  async isResyncing(userId: string, projectId: string): Promise<boolean> {
    try {
      return !!(await this.jobs.pendingJobId(QUEUES.peopleSync, this.resyncKey(userId, projectId)))
    } catch (err) {
      this.logger.warn(`Could not read sync state for project ${projectId}: ${errorMessage(err)}`)
      return false
    }
  }

  /**
   * Auto-resync entry point for the `GET /people` read. If the project's
   * people data is stale (or never synced), queue a sync and return `true`.
   * Also `true` while one is already waiting or running; `false` when the
   * data is fresh / nothing to sync.
   *
   * The read endpoint returns the CURRENT people immediately alongside this
   * flag; the frontend polls until it flips back to `false`.
   */
  async startResyncIfStale(userId: string, projectId: string): Promise<boolean> {
    if (await this.isResyncing(userId, projectId)) return true
    // Paused account: the list shows what's stored; nothing new is pulled.
    if (!(await this.isDataActive(userId))) return false

    let needsResync: boolean
    try {
      needsResync = await this.projectNeedsResync(userId, projectId)
    } catch (err) {
      this.logger.warn(`Could not evaluate resync need for project ${projectId}: ${errorMessage(err)}`)
      return false
    }
    if (!needsResync) return false

    try {
      await this.jobs.enqueue<PeopleSyncJob>(
        QUEUES.peopleSync,
        this.resyncKey(userId, projectId),
        { userId, projectId },
      )
    } catch (err) {
      this.logger.warn(`Could not queue resync for project ${projectId}: ${errorMessage(err)}`)
      return false
    }
    return true
  }

  /**
   * "Sync people" button: queue the project's sync (or join the one already
   * waiting/running) and wait for it, so the caller gets the counts. A sync
   * that takes longer than the wait keeps going; the answer then says
   * `inProgress` and the list's polling picks up the result.
   */
  async syncNow(userId: string, projectId: string): Promise<ProjectPeopleSyncResult> {
    if (!this.jobs.durable) return this.syncPeopleForProject(userId, projectId)

    const key = this.resyncKey(userId, projectId)
    const data: PeopleSyncJob = { userId, projectId }
    const id =
      (await this.jobs.pendingJobId(QUEUES.peopleSync, key)) ??
      (await this.jobs.enqueue(QUEUES.peopleSync, key, data)) ??
      // Lost a race with another request that just queued it.
      (await this.jobs.pendingJobId(QUEUES.peopleSync, key))
    if (!id) throw new BadGatewayException('Could not start the people sync')

    const outcome = await this.jobs.waitFor(QUEUES.peopleSync, id, SYNC_NOW_WAIT_MS)
    if (outcome.state === 'failed') throw new BadGatewayException(outcome.error)
    if (outcome.state === 'pending') return { processed: 0, connections: [], inProgress: true }
    return (outcome.output as ProjectPeopleSyncResult | null) ?? { processed: 0, connections: [] }
  }

  /**
   * A project needs a resync when ANY syncable connection:
   *   - has never synced (no state / no `last_synced_at`), OR
   *   - is mid-backfill (`last_status === Backfilling`) — a resumable scan
   *     the connector wants poked again to continue, OR
   *   - is stale (`last_synced_at` older than the freshness window).
   *
   * It also returns true when there are NO syncable (project-scoped)
   * connections but orphan people rows still exist — so the sync pass
   * can clear them.
   *
   * It reads only the GENERIC sync-state columns (`last_synced_at`,
   * `last_status`) — never a connector's private `cursor` — so it stays
   * decoupled from how each platform tracks resume position.
   */
  private async projectNeedsResync(userId: string, projectId: string): Promise<boolean> {
    // Project-scoped only — 'people' in connections/connection-scope.ts.
    const syncableConnections: UserConnection[] =
      await this.scope.resolveProjectConnections(userId, projectId, 'people')
    if (syncableConnections.length === 0) {
      // No project-scoped people source — still run a pass when orphan
      // people rows remain (e.g. from the old Common-connection leak, or
      // after the last scoped connection was reassigned away).
      const { count, error: countError } = await this.peopleRepository.countByProject(
        userId,
        projectId,
      )
      if (countError) throw new Error(countError.message)
      return (count ?? 0) > 0
    }

    const { data: stateRows, error: stateError } =
      await this.peopleRepository.findSyncStateByProject(userId, projectId)
    if (stateError) throw new Error(stateError.message)

    const stateByConnection = new Map<
      string,
      { lastSyncedAt: string | null; status: string | null }
    >()
    for (const row of (stateRows ?? []) as {
      connection_id: string
      last_synced_at: string | null
      last_status: string | null
    }[]) {
      stateByConnection.set(row.connection_id, {
        lastSyncedAt: row.last_synced_at ?? null,
        status: row.last_status ?? null,
      })
    }

    const now = Date.now()
    return syncableConnections.some((connection) => {
      const state = stateByConnection.get(connection.id)
      if (!state || !state.lastSyncedAt) return true // never synced
      if (state.status === PeopleSyncStatus.Backfilling) return true // resumable scan pending
      return now - new Date(state.lastSyncedAt).getTime() > RESYNC_STALENESS_MS
    })
  }

  private resyncKey(userId: string, projectId: string): string {
    return `${userId}:${projectId}`
  }

  /**
   * Sync people for a WHOLE project — loads the user's connections
   * scoped to THIS project (filtered by syncable types), then syncs
   * each in parallel.
   *
   * Common (`project_id IS NULL`) connections are NOT auto-included:
   * a shared PostHog/Stripe would otherwise dump the same people into
   * every new project on first People-page load. Assign the connection
   * to the project (or create one scoped to it) before people will sync.
   *
   * Connection types that don't provide people data (webhook,
   * sentry, vercel, calendly-not-yet, mcp, …) are skipped — only the
   * ones the dispatcher above knows how to handle.
   *
   * Per-connection failures are swallowed + logged so one broken
   * credential doesn't abort the others; the caller gets the total
   * processed plus a per-connection breakdown.
   */
  async syncPeopleForProject(
    userId: string,
    projectId: string,
  ): Promise<ProjectPeopleSyncResult> {
    // Project-scoped only — 'people' in connections/connection-scope.ts.
    const syncable: UserConnection[] =
      await this.scope.resolveProjectConnections(userId, projectId, 'people')
    if (syncable.length === 0) {
      // Nothing to pull — clear any orphan people left behind by a
      // prior Common-connection sync or a reassigned connection.
      const { error: deleteError } = await this.peopleRepository.deleteByProject(
        userId,
        projectId,
      )
      if (deleteError) throw new Error(deleteError.message)
      this.logger.log(
        `syncProject done  project=${projectId} connections=0 people=0 (cleared orphans)`,
      )
      return { processed: 0, connections: [] }
    }

    const syncResult = await this.syncPeopleFromConnections(
      syncable,
      userId,
      projectId,
    )

    this.logger.log(
      `syncProject done  project=${projectId} connections=${syncResult.connections.length} people=${syncResult.processed}`,
    )
    return syncResult
  }

  /**
   * Sync people from each connection in parallel. Per-connection
   * failures are logged and returned in the breakdown without
   * aborting the rest.
   */
  private async syncPeopleFromConnections(
    connections: UserConnection[],
    userId: string,
    projectId: string,
  ): Promise<ProjectPeopleSyncResult> {
    const connectionResults = await Promise.all(
      connections.map(connection =>
        this.syncPeopleFromConnectionSafely(connection, userId, projectId),
      ),
    )

    const processed = connectionResults.reduce(
      (total, result) => total + result.processed,
      0,
    )

    return { processed, connections: connectionResults }
  }

  /** Catches errors so one broken connection doesn't abort project sync. */
  private async syncPeopleFromConnectionSafely(
    connection: UserConnection,
    userId: string,
    projectId: string,
  ): Promise<ConnectionPeopleSyncResult> {
    try {
      const { processed, source } = await this.syncPeopleFromConnection(
        connection,
        userId,
        projectId,
      )
      await this.health.markOk(connection.id)
      return { connectionId: connection.id, source, processed }
    } catch (err) {
      const errorKind = await this.health.markFailure(connection.id, err)
      // Full message for the logs only: it can carry part of the provider's
      // response body. The browser gets the sanitised sentence.
      this.logger.warn(
        `syncProject: connection ${connection.id} (${connection.type}) failed — ${errorMessage(err)}`,
      )
      return {
        connectionId: connection.id,
        source: connection.type,
        processed: 0,
        error: describeConnectionError(err, errorKind),
        errorKind,
      }
    }
  }

  async syncPeopleFromConnection(
    connection: UserConnection,
    userId: string,
    projectId: string,
  ): Promise<{ processed: number; source: string }> {
    switch (connection.type) {
      case 'stripe':
      case 'stripe_manual': {
        const { processed } = await this.stripeSync.sync(
          connection.id,
          projectId,
          userId,
        )
        return { processed, source: 'stripe' }
      }
      case 'posthog': {
        const { processed } = await this.posthogSync.sync(
          connection.id,
          projectId,
          userId,
        )
        return { processed, source: 'posthog' }
      }
      default:
        throw new BadRequestException(
          `People sync not yet supported for connection type '${connection.type}'.`,
        )
    }
  }
}

// The connection types people sync handles are listed under 'people' in
// `PURPOSE_TYPES` (connections/connection-scope.ts). Keep that list in sync
// with the `switch` in `syncPeopleFromConnection` — add a type there AND a
// case here together.

/**
 * How long a connection's people data is considered fresh. A `GET /people`
 * with `autoResync` only triggers a background resync once data is older than
 * this — so normal page loads don't hammer the platforms.
 */
const RESYNC_STALENESS_MS = 5 * 60 * 1000 // 5 minutes

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
