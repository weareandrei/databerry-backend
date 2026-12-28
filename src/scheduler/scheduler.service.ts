import { Injectable, Logger, Optional } from '@nestjs/common'
import { DataAccessService } from '../billing/data-access.service'
import { Cron } from '@nestjs/schedule'
import { ConnectionsRepository } from '../connections/connections.repository'
import { ConnectionHealthService } from '../connections/connection-health.service'
import { StripeRepository } from '../stripe/stripe.repository'
import { ViewsRepository } from '../views/views.repository'
import { PosthogCredentialsService } from '../posthog/connection/credentials'
import { PosthogApiClient } from '../posthog/posthog-api.client'
import { dateRangeValues, tzDateRangeCondition } from '../posthog/views/live/hogql-utils'
import { fetchAccountCharges, getConnectionProductFilter, getStripeAccountIdForConnection } from '../stripe/views/storage-queries'
import { addDaysToDateStr, todayInTz } from '../common/tz'
import { UserTimezoneService } from '../common/user-timezone.service'
import { CronLockService } from '../common/cron-lock.service'

interface PendingRow {
  id: string
  view_id: string
  created_at: string
  views: {
    type: string
    connection_id: string
    config: Record<string, unknown>
    user_id: string | null
    connections: {
      type: string
    }
  }
}

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name)

  constructor(
    private readonly viewsRepository: ViewsRepository,
    private readonly posthogCredentialsService: PosthogCredentialsService,
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly stripeRepository: StripeRepository,
    private readonly userTimezone: UserTimezoneService,
    private readonly cronLock: CronLockService,
    private readonly health: ConnectionHealthService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  /**
   * Every 30 min. Skipped while the previous sweep is still running (here,
   * or on another instance once the cron-lock script is applied).
   */
  @Cron('0 */30 * * * *')
  async syncPendingViews(): Promise<void> {
    await this.cronLock.runExclusive('sync-pending-views', 25 * 60, () => this.sweep())
  }

  private async sweep(): Promise<void> {
    // `views_values.created_at` dates are stamped in each view owner's
    // timezone (user_settings.timezone, else UTC), and a cron has no single
    // "today". The user's today/yesterday always falls within UTC
    // [today-2, today+1] (offsets span UTC-12..UTC+14), so query that window.
    const utcToday = todayInTz('UTC')
    const dates = [-2, -1, 0, 1].map(n => addDaysToDateStr(utcToday, n))

    this.logger.log(`\n  ► syncPendingViews  dates=[${dates.join(', ')}]`)

    const { data: rows, error } = await this.viewsRepository.findPendingSyncRows(dates)

    if (error) {
      this.logger.error(`  ✗ Failed to query pending rows\n  ${error.message}`)
      return
    }

    if (!rows || rows.length === 0) {
      this.logger.log('  → No rows need sync')
      return
    }

    this.logger.log(`  → Found ${rows.length} row(s) to sync`)

    // Paid-only: rows of paused accounts stay unsynced (nothing new is
    // fetched for them); they're picked up once the account is active again.
    const pending = rows as unknown as PendingRow[]
    const owners = pending.map(r => r.views.user_id).filter((id): id is string => !!id)
    const active = this.dataAccess ? await this.dataAccess.activeUsers(owners) : new Set(owners)
    const runnable = pending.filter(r => !r.views.user_id || active.has(r.views.user_id))
    if (runnable.length < pending.length) {
      this.logger.log(`  → Skipped ${pending.length - runnable.length} row(s) of paused accounts`)
    }

    for (const row of runnable) {
      try {
        const value = await this.fetchValue(row)
        const { error: updateErr } = await this.viewsRepository.markValueSynced(row.id, value)

        if (updateErr) {
          this.logger.error(`  ✗ Failed to write synced value for id=${row.id}\n  ${updateErr.message}`)
        } else {
          this.logger.log(`  ✓ Synced views_values.id=${row.id}  value=${value}`)
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        this.logger.error(`  ✗ Sync failed for views_values.id=${row.id}\n  ${msg}`)
      }
    }
  }

  private async fetchValue(row: PendingRow): Promise<string> {
    const connType = row.views.connections.type

    switch (connType) {
      case 'posthog':
        return this.fetchPosthogCount(row)
      case 'stripe_manual':
      case 'stripe':
        return this.fetchStripeRevenue(row)
      default:
        throw new Error(`No sync handler for connection type: ${connType}`)
    }
  }

  private async fetchPosthogCount(row: PendingRow): Promise<string> {
    const connectionId = row.views.connection_id
    const eventName = (row.views.config?.eventName as string | undefined) ?? ''

    if (!eventName) {
      // Not a count of 0: leave the row unsynced rather than store a made-up zero.
      throw new Error(`No eventName in view config for view_id=${row.view_id}`)
    }

    const ph = await this.posthogCredentialsService.getCredentials(connectionId)
    if (!ph) throw new Error(`PostHog credentials not found for connection ${connectionId}`)

    const client = new PosthogApiClient(ph)
    // The row's date is a calendar day in the owner's tz, so count that
    // local day — `toDate(timestamp)` alone is the UTC day. Event name and
    // date are placeholders; the tz is validated by UserTimezoneService.
    const tz = await this.userTimezone.forUser(row.views.user_id)
    const day = String(row.created_at).slice(0, 10)
    const hogqlQuery = `SELECT count() FROM events WHERE event = {eventName} AND ${tzDateRangeCondition(tz)}`

    try {
      const json = (await client.queryHogql(hogqlQuery, {
        eventName,
        ...dateRangeValues(day, day),
      })) as { results?: [[number]] }
      await this.health.markOk(connectionId)
      return String(json.results?.[0]?.[0] ?? 0)
    } catch (err) {
      await this.health.markFailure(connectionId, err)
      throw new Error(`PostHog query API: ${String(err)}`)
    }
  }

  private async fetchStripeRevenue(row: PendingRow): Promise<string> {
    const connectionId = row.views.connection_id

    const accountId = await getStripeAccountIdForConnection(
      this.connectionsRepository,
      connectionId,
    )
    // A connection with no Stripe account can't have earned 0: don't store one.
    if (!accountId) throw new Error(`No Stripe account for connection ${connectionId}`)

    const productFilter = await getConnectionProductFilter(
      this.connectionsRepository,
      connectionId,
    )
    const date = row.created_at
    // Same local-day boundaries the dashboard uses (owner's stored tz).
    const tz = await this.userTimezone.forUser(row.views.user_id)
    const { rows: charges } = await fetchAccountCharges(
      this.stripeRepository,
      accountId,
      date,
      date,
      productFilter,
      tz,
    )

    const total = charges.reduce((sum, c) => sum + c.amount, 0)
    return String(total)
  }
}
