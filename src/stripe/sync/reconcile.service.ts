import { Injectable, Logger, Optional } from '@nestjs/common'
import { DataAccessService } from '../../billing/data-access.service'
import { Cron } from '@nestjs/schedule'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import { CronLockService } from '../../common/cron-lock.service'
import { JobsService } from '../../jobs/jobs.service'
import { QUEUES, type StripeAccountJob } from '../../jobs/queues'
import { StripeRepository } from '../stripe.repository'
import { ensureSyncedThrough, type StripeSyncRepos } from './ensure-synced.helper'

const RECONCILE_WINDOW_HOURS = 7 * 24

/** Page size when listing accounts (PostgREST caps a read at 1000). */
const PAGE = 500

@Injectable()
export class StripeReconcileService {
  private readonly logger = new Logger(StripeReconcileService.name)

  constructor(
    private readonly stripeRepository: StripeRepository,
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly health: ConnectionHealthService,
    private readonly cronLock: CronLockService,
    private readonly jobs: JobsService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {
    jobs.register<StripeAccountJob>(QUEUES.stripeReconcile, ({ accountId }) =>
      this.reconcileAccount(accountId, { rethrow: true }),
    )
  }

  private syncRepos(): StripeSyncRepos {
    return {
      stripe: this.stripeRepository,
      connections: this.connectionsRepository,
      health: this.health,
    }
  }

  /**
   * Cron: 02:00 UTC daily — well past the 30-min view-sync sweep. Queues
   * one `stripe-reconcile` job per backfilled account; the queue runs them
   * a few at a time, retries failures and survives restarts. The lock only
   * stops two instances from listing at once (queueing twice is harmless:
   * a waiting job for an account absorbs the duplicate).
   */
  @Cron('0 0 2 * * *')
  async reconcileAllAccounts(): Promise<void> {
    await this.cronLock.runExclusive('stripe-reconcile', 30 * 60, () => this.queueAll())
  }

  private async queueAll(): Promise<void> {
    let queued = 0
    let paused = 0
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await this.stripeRepository.listCompleteAccountIds(from, from + PAGE - 1)
      if (error) {
        this.logger.error(`  ✗ failed to list accounts: ${error.message}`)
        return
      }
      for (const { id } of (data ?? []) as { id: string }[]) {
        // Paid-only: nothing new is pulled while every owner is paused.
        if (this.dataAccess && !(await this.dataAccess.isStripeAccountActive(id))) {
          paused++
          continue
        }
        await this.jobs.enqueue<StripeAccountJob>(QUEUES.stripeReconcile, id, { accountId: id })
        queued++
      }
      if (!data || data.length < PAGE) break
    }
    this.logger.log(
      `  ► reconcile: queued ${queued} account(s)  window=${RECONCILE_WINDOW_HOURS}h` +
        (paused > 0 ? `  skipped ${paused} (data paused)` : ''),
    )
  }

  async reconcileAccount(
    stripeAccountId: string,
    { rethrow = false }: { rethrow?: boolean } = {},
  ): Promise<void> {
    if (this.dataAccess && !(await this.dataAccess.isStripeAccountActive(stripeAccountId))) {
      this.logger.log(`  reconcile ${stripeAccountId} skipped (account data paused)`)
      return
    }
    try {
      const now = Math.floor(Date.now() / 1000)
      const since = now - RECONCILE_WINDOW_HOURS * 3600

      const result = await ensureSyncedThrough(
        this.syncRepos(),
        stripeAccountId,
        since,
        now,
        {
          includeSubscriptions: true,
          triggeredBy: 'reconcile',
        },
        this.logger,
      )

      this.logger.log(
        `  ✓ reconciled ${stripeAccountId} — ${result.chargeCount} charge(s) over last ${RECONCILE_WINDOW_HOURS}h, ${result.subCount} sub(s)`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.logger.error(`  ✗ reconcile failed for ${stripeAccountId}: ${msg}`)
      if (rethrow) throw err
    }
  }
}
