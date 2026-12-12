import { Injectable, Logger } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { CronLockService } from '../../common/cron-lock.service'
import { JobsService } from '../../jobs/jobs.service'
import { QUEUES, type StripeAccountJob } from '../../jobs/queues'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import { StripeRepository } from '../stripe.repository'
import { StripeApiClient } from '../stripe-api.client'
import { ensureSyncedThrough, type StripeSyncRepos } from './ensure-synced.helper'
import {
  setBackfillStatus,
  upsertAccount,
} from './persist.helper'
import type { StripeAccountRow } from './types'

const BACKFILL_DAYS = 90

/**
 * How long an `in_progress` row can sit before we treat it as orphaned and
 * reclaim it. A real backfill of a 90-day window is seconds-to-a-minute on
 * tiny accounts and a few minutes on busy ones; anything older than this is
 * almost certainly a crashed/restarted process.
 *
 * Without this, a server restart mid-backfill (or an exception thrown
 * BEFORE the catch handler can write `'error'` — for example if the
 * `stripe_accounts` row schema is missing the `backfill_error` column)
 * leaves the user permanently stuck behind "Importing 90 days of payment
 * history…", because every subsequent `backfillAccount` call short-circuits
 * on the stale `in_progress` flag.
 */
const STALE_IN_PROGRESS_MS = 5 * 60_000 // 5 minutes

/** Page size when sweeping `stripe_accounts` (PostgREST caps a read at 1000). */
const SWEEP_PAGE = 500

/**
 * Determine livemode from a Stripe key/token prefix. Stripe encodes mode in
 * every key kind we care about: secret keys (`sk_test_*` / `sk_live_*`),
 * restricted keys (`rk_test_*` / `rk_live_*`), and OAuth access tokens
 * (which are issued as `sk_test_*` / `sk_live_*` depending on the mode the
 * user authorised in). Publishable keys (`pk_*`) aren't used here, but
 * follow the same pattern.
 *
 * We only fall back to this when Stripe's `/v1/account` response omits
 * `livemode` (observed for some restricted-key permission shapes). The
 * prefix is authoritative — Stripe will refuse mismatched calls on the
 * same key, so there's no ambiguity to resolve.
 */
function deriveLivemodeFromKey(key: string): boolean {
  if (key.includes('_live_')) return true
  if (key.includes('_test_')) return false
  // Defensive: rather than guess, fail loudly. Better to surface an
  // unexpected key shape now than to mis-record an account as test/live.
  throw new Error(
    `Cannot derive livemode from Stripe key — expected '*_test_*' or '*_live_*' in prefix`,
  )
}

@Injectable()
export class StripeBackfillService {
  private readonly logger = new Logger(StripeBackfillService.name)

  constructor(
    private readonly stripeRepository: StripeRepository,
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly health: ConnectionHealthService,
    private readonly jobs: JobsService,
    private readonly cronLock: CronLockService,
  ) {
    jobs.register<StripeAccountJob>(QUEUES.stripeAccountSync, ({ accountId }) =>
      this.runAccountSync(accountId),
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
   * Resolve a Stripe account from raw credentials (without needing an
   * existing `connections_*` row). Used at connection-creation time before
   * the FK is set, so we can know the account ID and dedup against existing
   * stripe_accounts rows.
   *
   * Pass `key` so we can derive `livemode` when the Stripe API omits it.
   * Restricted Keys (`rk_*`) sometimes return a trimmed Account payload
   * without `livemode`, which we can't store (NOT NULL on the column).
   * The key prefix (`*_test_*` vs `*_live_*`) is authoritative and never
   * lies, so we use it as a fallback. For OAuth, `key` is the access
   * token (`sk_test_*` / `sk_live_*`), which encodes mode the same way.
   */
  async resolveAccountFromCredentials(
    client: StripeApiClient,
    key: string,
  ): Promise<StripeAccountRow> {
    let account: StripeAccountRow
    try {
      account = (await client.get('account')) as unknown as StripeAccountRow
    } catch (err) {
      // Restricted keys created per our setup instructions (Read on
      // Charges / Customers / Subscriptions / Products) do NOT carry
      // `accounts_kyc_basic_read` ("Basic Business Contact
      // Information"), which Stripe now requires for /v1/account.
      // That failure does NOT mean the key is bad — Stripe
      // AUTHENTICATED it (the permission error even names the
      // account id). Rejecting here forced users to grant a KYC
      // permission we never use, purely to satisfy our own probe.
      //
      // Recovery: pull the `acct_…` id out of Stripe's error text,
      // then prove the key can read what we ACTUALLY need with a
      // 1-charge probe. Genuinely invalid keys (rotated / deleted)
      // fail with no account id in the message and still reject.
      const msg = err instanceof Error ? err.message : String(err)
      const acctId = /acct_[A-Za-z0-9]+/.exec(msg)?.[0]
      const scopeLimited = /required permissions|Permission denied/i.test(msg)
      if (!acctId || !scopeLimited) throw err

      this.logger.log(
        `  → /v1/account is scope-limited for this restricted key; recovered ${acctId} from the error. Probing Charges read…`,
      )
      try {
        await client.get('charges', { limit: '1' })
      } catch (probeErr) {
        const probeMsg =
          probeErr instanceof Error ? probeErr.message : String(probeErr)
        if (/required permissions|Permission denied/i.test(probeMsg)) {
          // The key authenticates but can't read the data we chart —
          // THIS is the precise, actionable rejection.
          throw new Error(
            "this key can't read Charges. Edit the key in the Stripe Dashboard and grant Read access to Charges, Customers, Subscriptions, and Products",
          )
        }
        throw probeErr
      }

      return {
        id: acctId,
        business_profile: null,
        livemode: deriveLivemodeFromKey(key),
      }
    }

    if (!account?.id) {
      throw new Error('Stripe /v1/account returned no account id')
    }
    if (typeof account.livemode !== 'boolean') {
      account.livemode = deriveLivemodeFromKey(key)
    }
    return account
  }

  /**
   * Resolve a Stripe account from a raw API key. Convenience wrapper for
   * manual-API-key connection creation.
   */
  async resolveAccountFromApiKey(apiKey: string): Promise<StripeAccountRow> {
    return this.resolveAccountFromCredentials(new StripeApiClient(apiKey), apiKey)
  }

  /**
   * Kick off (or re-run) a 90-day backfill for a Stripe account. Idempotent:
   *   - if `backfill_status === 'complete'`, returns immediately;
   *   - if `'in_progress'`, returns immediately (some other connection's
   *     creation handler is already doing the work);
   *   - else marks the account `'in_progress'`, runs, and marks `'complete'`
   *     (or `'error'` on failure, leaving partial rows in place — re-running
   *     will reach a consistent state thanks to upsert).
   *
   * With `exclusive` (the job queue, which guarantees one run per account)
   * a leftover `in_progress` from a crashed run is taken over at once, and
   * a failure is rethrown after recording it so the queue retries.
   */
  async backfillAccount(
    stripeAccountId: string,
    { exclusive = false }: { exclusive?: boolean } = {},
  ): Promise<void> {
    const { data: existing } =
      await this.stripeRepository.findBackfillStatusAndStartedAt(stripeAccountId)

    if (!existing) {
      this.logger.warn(`  ⚠ backfillAccount: ${stripeAccountId} row missing — caller must upsertAccount first`)
      return
    }

    if (existing.backfill_status === 'complete') {
      this.logger.log(`  → backfill skipped — ${stripeAccountId} already complete`)
      return
    }
    if (existing.backfill_status === 'in_progress' && !exclusive) {
      // Reclaim the row if the previous run looks orphaned. Without this, a
      // crash or process restart mid-backfill traps the account forever (the
      // user just sees the picker spinner; we'd see "already in progress" in
      // logs every time they retry).
      const startedAt = existing.backfill_started_at as string | null
      const ageMs = startedAt ? Date.now() - Date.parse(startedAt) : Infinity
      if (ageMs < STALE_IN_PROGRESS_MS) {
        this.logger.log(
          `  → backfill skipped — ${stripeAccountId} already in progress (age=${Math.round(ageMs / 1000)}s)`,
        )
        return
      }
      this.logger.warn(
        `  ⚠ backfill: ${stripeAccountId} stuck 'in_progress' for ${
          startedAt ? `${Math.round(ageMs / 1000)}s` : 'unknown duration (no started_at)'
        } — treating as orphan and restarting`,
      )
    }

    this.logger.log(`\n  ► backfillAccount START  account=${stripeAccountId}  window=${BACKFILL_DAYS}d`)

    try {
      await setBackfillStatus(this.stripeRepository, stripeAccountId, 'in_progress')
      this.logger.log(`  → status=in_progress  account=${stripeAccountId}`)

      const now = Math.floor(Date.now() / 1000)
      const since = now - BACKFILL_DAYS * 86_400

      // Heavy passes are all on for a backfill — first-time setup needs the
      // full catalogue (picker), customer table (top-customers tile), and
      // subscription set (MRR/churn).
      const result = await ensureSyncedThrough(
        this.syncRepos(),
        stripeAccountId,
        since,
        now,
        {
          includeProducts: true,
          includeCustomers: true,
          includeSubscriptions: true,
          triggeredBy: 'backfill',
        },
        this.logger,
      )

      const { error: throughErr } = await this.stripeRepository.updateAccount(
        stripeAccountId,
        { backfilled_through: new Date(since * 1000).toISOString() },
      )
      if (throughErr) {
        this.logger.warn(`  ⚠ failed to set backfilled_through: ${throughErr.message}`)
      }

      await setBackfillStatus(this.stripeRepository, stripeAccountId, 'complete')
      this.logger.log(
        `  ✓ backfillAccount END    account=${stripeAccountId}  products=${result.productCount}  charges=${result.chargeCount}  customers=${result.customerCount}  subs=${result.subCount}  window=${BACKFILL_DAYS}d`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const stack = err instanceof Error ? err.stack : undefined
      this.logger.error(`  ✗ backfillAccount FAILED  account=${stripeAccountId}  msg="${msg}"`)
      if (stack) this.logger.error(stack)
      await setBackfillStatus(this.stripeRepository, stripeAccountId, 'error', msg).catch(() => {})
      if (exclusive) throw err
    }
  }

  /**
   * Upsert a stripe_accounts row from a freshly-resolved account. Awaited.
   *
   * Connection-creation callers MUST call this BEFORE inserting the
   * credential row (`connections_stripe` / `connections_stripe_manual`),
   * because those tables FK into `stripe_accounts.id`. Calling this
   * helper after the credential insert is a foreign-key violation.
   *
   * Idempotent (`upsertAccount` uses `onConflict: 'id'`). Cheap to call
   * twice.
   */
  async upsertAccountRow(account: StripeAccountRow): Promise<void> {
    await upsertAccount(this.stripeRepository, account)
  }

  /**
   * Queue the 90-day backfill (or, for an already-backfilled account, the
   * gap-fill since its last sync). Returns immediately; the job queue runs
   * it, retries it with backoff and never runs two for one account at once.
   *
   * Callers MUST have already (a) upserted the `stripe_accounts` row and
   * (b) inserted the credential row — the job looks the credentials up.
   */
  kickBackfill(stripeAccountId: string): void {
    this.jobs.enqueueDetached<StripeAccountJob>(QUEUES.stripeAccountSync, stripeAccountId, {
      accountId: stripeAccountId,
    })
  }

  /**
   * Connection-creation entrypoint. A second connection to an account
   * that's already backfilled must still pull what happened since its last
   * sync (a plain backfill would short-circuit on `complete`) — the job
   * handles both cases, see `runAccountSync`.
   */
  kickBackfillOnConnect(stripeAccountId: string): void {
    this.kickBackfill(stripeAccountId)
  }

  /**
   * Every 6 hours: queue any account whose backfill isn't complete — one
   * that ran out of retries, was never queued (the enqueue failed), or is
   * still marked running from before this queue existed. Accounts with a
   * job already waiting or running, or with no credentials left, are
   * skipped.
   */
  @Cron('0 15 */6 * * *')
  async retryIncompleteBackfills(): Promise<void> {
    await this.cronLock.runExclusive('stripe-backfill-sweep', 30 * 60, async () => {
      let queued = 0
      for (let from = 0; ; from += SWEEP_PAGE) {
        const { data, error } = await this.stripeRepository.listIncompleteAccountIds(
          from,
          from + SWEEP_PAGE - 1,
        )
        if (error) throw new Error(`list incomplete Stripe accounts: ${error.message}`)
        for (const { id } of (data ?? []) as { id: string }[]) {
          if (!(await this.hasCredentials(id))) continue
          if (await this.jobs.pendingJobId(QUEUES.stripeAccountSync, id)) continue
          this.kickBackfill(id)
          queued++
        }
        if (!data || data.length < SWEEP_PAGE) break
      }
      if (queued > 0) this.logger.log(`  → queued ${queued} incomplete Stripe backfill(s)`)
    })
  }

  /** Whether any connection still holds credentials for this account. */
  private async hasCredentials(stripeAccountId: string): Promise<boolean> {
    const { data: manual } =
      await this.connectionsRepository.getManualCredentialByAccount(stripeAccountId)
    if (manual?.api_key) return true
    const { data: oauth } =
      await this.connectionsRepository.getOAuthCredentialByAccount(stripeAccountId)
    return !!oauth?.access_token
  }

  /**
   * The `stripe-account-sync` job. First-time / previously failed accounts
   * get the 90-day backfill; already-complete ones get a gap-fill since
   * their last sync. Throws on failure so the queue retries.
   */
  private async runAccountSync(stripeAccountId: string): Promise<void> {
    const { data: existing, error } =
      await this.stripeRepository.findBackfillStatusAndLastSyncedAt(stripeAccountId)
    if (error) throw new Error(`stripe_accounts read: ${error.message}`)

    if (!existing) {
      // Account row gone (connection deleted) — nothing to do, don't retry.
      this.logger.warn(`  ⚠ stripe-account-sync: ${stripeAccountId} row missing — skipping`)
      return
    }
    if (!(await this.hasCredentials(stripeAccountId))) {
      this.logger.warn(`  ⚠ stripe-account-sync: no credentials left for ${stripeAccountId} — skipping`)
      return
    }

    // Not finished a first-time backfill yet → use the lifecycle path.
    if (existing.backfill_status !== 'complete') {
      await this.backfillAccount(stripeAccountId, { exclusive: true })
      return
    }

    // Already complete. Fill any gap since the last sync. Cap at 24h so
    // a long-stale `last_synced_at` doesn't degrade into a near-full
    // backfill via the live-sync path; 24h matches what reconcile would
    // catch anyway, and going further back is a manual-reload concern.
    const lastSyncedAt = (existing.last_synced_at as string | null) ?? null
    const now = Math.floor(Date.now() / 1000)
    const lastSyncedUnix = lastSyncedAt ? Math.floor(Date.parse(lastSyncedAt) / 1000) : 0
    const since = Math.max(lastSyncedUnix, now - 24 * 3600)

    this.logger.log(
      `\n  ► stripe gap-fill  account=${stripeAccountId}  since=${new Date(since * 1000).toISOString()}`,
    )
    const result = await ensureSyncedThrough(
      this.syncRepos(),
      stripeAccountId,
      since,
      now,
      { includeSubscriptions: true, triggeredBy: 'reconnect' },
      this.logger,
    )
    this.logger.log(
      `  ✓ stripe gap-fill DONE  account=${stripeAccountId}  charges=${result.chargeCount}  subs=${result.subCount}`,
    )
  }

  /**
   * @deprecated Prefer the explicit two-step `upsertAccountRow` (before
   * the credential insert) + `kickBackfill` (after it). This composite
   * helper kicks the backfill before the credential row is in place,
   * which races and can leave the account stuck in `backfill_status='error'`.
   * Kept only for paths that don't FK into `stripe_accounts`.
   */
  async ensureAccountAndBackfill(account: StripeAccountRow): Promise<void> {
    await this.upsertAccountRow(account)
    this.kickBackfill(account.id)
  }
}
