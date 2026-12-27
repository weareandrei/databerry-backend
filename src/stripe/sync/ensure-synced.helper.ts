import type { Logger } from '@nestjs/common'
import { ConnectionNeedsSetupException } from '../../common/integration-errors'
import { isMissingColumnError } from '../../common/schema-compat'
import { StripePermissionError } from '../stripe-api.client'
import type { ConnectionsRepository } from '../../connections/connections.repository'
import type { StripeRepository } from '../stripe.repository'
import type { ConnectionHealthService } from '../../connections/connection-health.service'
import { createStripeApiClientForAccount } from './account-getter.helper'
import { bumpLastSyncedAt } from './persist.helper'
import {
  syncCharges,
  syncCustomers,
  syncProducts,
  syncSubscriptions,
} from './sync-range.helper'

export interface StripeSyncRepos {
  stripe: StripeRepository
  connections: ConnectionsRepository
  /** When set, the sync's outcome is recorded on every connection of the account. */
  health?: ConnectionHealthService
}

/**
 * What triggered this sync — used purely for logging so we can correlate
 * "why did this Stripe API spend happen" between live, reload, reconnect,
 * reconcile, and the initial 90-day backfill.
 */
export type SyncTrigger =
  | 'backfill'
  | 'reconcile'
  | 'reconnect'
  | 'live'
  | 'reload'

export interface SyncOpts {
  /** Sync the full product catalogue. Heavy — only true on initial backfill / manual reload. */
  includeProducts?: boolean
  /** Sync the full customer list. Heavy — same caveat as products. */
  includeCustomers?: boolean
  /** Sync the full subscription list. Mandatory on reconcile (catches cancellations). */
  includeSubscriptions?: boolean
  /**
   * Move `last_synced_at` to the end of the window (default true). Off for
   * the older slices of a backfill: the newest slice already set it, and
   * an older end would make live sync re-pull days it has.
   */
  bumpLastSynced?: boolean
  /** For log correlation only. */
  triggeredBy?: SyncTrigger
}

export interface SyncResult {
  chargeCount: number
  productCount?: number
  customerCount?: number
  subCount?: number
  /** Resources the key couldn't read, after this sync (see `MissingPermissions`). */
  missingPermissions: string[]
}

/**
 * Resources whose own pass is optional: a key without them still gives
 * revenue, so a permission error skips that pass instead of failing the
 * sync. Charges are required — without them there's nothing to show.
 */
const OPTIONAL_PASSES = ['products', 'customers', 'subscriptions'] as const

/** Readable names for the permission message, in Stripe's own words. */
const PERMISSION_NAMES: Record<string, string> = {
  charges: 'Charges',
  products: 'Products',
  customers: 'Customers',
  subscriptions: 'Subscriptions',
  invoices: 'Invoices',
  invoice_payments: 'Invoices',
  checkout: 'Checkout Sessions',
}

/**
 * Some of the data a dashboard needs can't be read with this key. Stored
 * as the connection's `needs_setup` health with this message, so the
 * connections list says exactly which Read permission to add.
 */
export class StripeMissingPermissionsError extends ConnectionNeedsSetupException {
  constructor(readonly resources: string[]) {
    const names = [...new Set(resources.map(r => PERMISSION_NAMES[r] ?? r))]
    super(
      '',
      `This Stripe key can't read ${names.join(', ')}. In Stripe → Developers → API keys, ` +
        `edit the key and give it Read access to ${names.join(', ')}.`,
    )
  }
}

/**
 * Of the missing permissions, the ones that leave a tile empty or wrong
 * (subscriptions → MRR, customers → names, products → the picker) and so
 * mark the connection `needs_setup`. Invoices / Checkout only matter for
 * product filters; they're reported on the account status and the product
 * picker instead of flagging every key made per our setup steps.
 */
export function healthAffectingPermissions(missing: string[]): string[] {
  return missing.filter(r => r === 'charges' || (OPTIONAL_PASSES as readonly string[]).includes(r))
}

/**
 * Single shared sync primitive — the body that backfill, reconcile, reconnect,
 * live-on-open, and manual-reload all call into. Pulls Stripe data into our
 * tables for the half-open `[since, until)` charge window plus the full sweeps
 * the caller opts into.
 *
 * Contract:
 *   - All-or-nothing freshness: `last_synced_at` is bumped ONLY on full
 *     success, to `until` (where the next live sync picks up). Mid-sync
 *     errors leave partial rows in place (idempotent upserts make that
 *     safe), but `last_synced_at` doesn't advance, so the next caller
 *     covers the gap. Throws on Stripe / persistence failure.
 *   - A restricted key without Products / Customers / Subscriptions read
 *     doesn't fail the sync: that pass is skipped, the rest is stored, and
 *     the connection is marked `needs_setup` naming the permission.
 *   - Does NOT touch `backfill_status` — that's a lifecycle field owned by
 *     `backfillAccount`. This helper is a pure sync, not a workflow stage.
 *   - Does NOT touch `backfilled_through` — that marker is the *oldest*
 *     point we have data for, only `backfillAccount` (initial 90d) and
 *     `reloadRecent` (when a user reaches further back) move it.
 *   - Charges-only is the default. The full passes (products / customers /
 *     subs) are paginated full-list scans — 5–15s on busy accounts — so
 *     they're opt-in. Live-on-open does not enable any of them; reconnect /
 *     reconcile / backfill / reload do.
 */
export async function ensureSyncedThrough(
  repos: StripeSyncRepos,
  stripeAccountId: string,
  sinceUnix: number,
  untilUnix: number,
  opts: SyncOpts = {},
  logger?: Logger,
): Promise<SyncResult> {
  try {
    const result = await runSync(repos, stripeAccountId, sinceUnix, untilUnix, opts, logger)
    const affecting = healthAffectingPermissions(result.missingPermissions)
    await repos.health?.markStripeAccount(
      stripeAccountId,
      affecting.length > 0 ? new StripeMissingPermissionsError(affecting) : undefined,
    )
    return result
  } catch (err) {
    if (err instanceof StripePermissionError) {
      // Only the charges pass lets a permission error through; remember it
      // so tiles can say "can't read Charges" instead of showing $0.
      await recordMissingPermissions(repos.stripe, stripeAccountId, [err.resource], [err.resource], logger)
    }
    await repos.health?.markStripeAccount(
      stripeAccountId,
      err instanceof StripePermissionError ? new StripeMissingPermissionsError([err.resource]) : err,
    )
    throw err
  }
}

async function runSync(
  repos: StripeSyncRepos,
  stripeAccountId: string,
  sinceUnix: number,
  untilUnix: number,
  opts: SyncOpts,
  logger?: Logger,
): Promise<SyncResult> {
  const tag = opts.triggeredBy ?? 'sync'
  const client = await createStripeApiClientForAccount(repos.connections, stripeAccountId)
  const denied = new Set<string>()
  // Reaching the end means the charges pass worked.
  const checked: string[] = ['charges']

  /** Run an optional full pass; a permission error skips it (noted in `denied`). */
  const optionalPass = async (
    resource: (typeof OPTIONAL_PASSES)[number],
    run: () => Promise<number>,
  ): Promise<number | undefined> => {
    checked.push(resource)
    try {
      const count = await run()
      logger?.log(`    [${tag}] sync ${resource} done — ${count}`)
      return count
    } catch (err) {
      if (!(err instanceof StripePermissionError)) throw err
      denied.add(resource)
      logger?.warn(`    [${tag}] sync ${resource} skipped — the key can't read ${resource}`)
      return undefined
    }
  }

  // Products first when included, so the picker UI sees fresh data before
  // the slower charges pass finishes (matches the existing backfill order).
  const productCount = opts.includeProducts
    ? await optionalPass('products', () => syncProducts(repos.stripe, stripeAccountId, client, logger))
    : undefined

  // Customers before charges: the charges pass fetches every customer it
  // references that isn't stored yet, one call each — on a first backfill
  // that was every customer (tens of thousands of calls) right before the
  // bulk list fetched them all again.
  const customerCount = opts.includeCustomers
    ? await optionalPass('customers', () => syncCustomers(repos.stripe, stripeAccountId, client, logger))
    : undefined

  const chargeCount = await syncCharges(
    repos.stripe,
    stripeAccountId,
    client,
    sinceUnix,
    untilUnix,
    logger,
    denied,
  )
  logger?.log(
    `    [${tag}] syncCharges done — ${chargeCount} (since=${new Date(
      sinceUnix * 1000,
    ).toISOString()} until=${new Date(untilUnix * 1000).toISOString()})`,
  )

  const subCount = opts.includeSubscriptions
    ? await optionalPass('subscriptions', () =>
        syncSubscriptions(repos.stripe, stripeAccountId, client, logger),
      )
    : undefined

  // Single owner of last_synced_at. Bumping only on full success means a
  // mid-sync exception leaves the timestamp untouched — the next caller
  // (whatever it is) will cover the same window again.
  if (opts.bumpLastSynced !== false) {
    await bumpLastSyncedAt(repos.stripe, stripeAccountId, new Date(untilUnix * 1000))
  }

  // A full sync (products included) tried everything, so it also clears
  // the line-item permissions (Invoices / Checkout) nothing complained about.
  if (opts.includeProducts) checked.push('invoices', 'invoice_payments', 'checkout')
  const missingPermissions = await recordMissingPermissions(
    repos.stripe,
    stripeAccountId,
    checked,
    [...denied],
    logger,
  )

  return { chargeCount, productCount, customerCount, subCount, missingPermissions }
}

/**
 * Merge this sync's findings into `stripe_accounts.missing_permissions`:
 * resources it checked are replaced by what it found, the others keep
 * their stored state (a charges-only live sync knows nothing about
 * subscriptions). Returns the merged list. Never throws: without the
 * column (scripts/2026-12-stripe-missing-permissions.sql not applied) it
 * returns this sync's findings only.
 */
export async function recordMissingPermissions(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
  checked: string[],
  denied: string[],
  logger?: Logger,
): Promise<string[]> {
  try {
    const { data, error } = await stripeRepo.findMissingPermissions(stripeAccountId)
    if (error) {
      if (!isMissingColumnError(error)) {
        logger?.warn(`    ⚠ missing_permissions read failed: ${error.message}`)
      }
      return denied
    }
    const stored = ((data?.missing_permissions as string[] | null) ?? []).filter(
      r => !checked.includes(r),
    )
    const merged = [...new Set([...stored, ...denied])].sort()
    const before = [...((data?.missing_permissions as string[] | null) ?? [])].sort()
    if (merged.join(',') !== before.join(',')) {
      const { error: updErr } = await stripeRepo.updateAccount(stripeAccountId, {
        missing_permissions: merged,
      })
      if (updErr) logger?.warn(`    ⚠ missing_permissions write failed: ${updErr.message}`)
    }
    return merged
  } catch (err) {
    logger?.warn(`    ⚠ missing_permissions bookkeeping failed: ${String(err)}`)
    return denied
  }
}
