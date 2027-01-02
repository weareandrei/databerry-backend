import type { Logger } from '@nestjs/common'
import type { Period } from '../../common/periods'
import { localMidnightUtc } from '../../common/tz'
import { minorUnits } from '../../stripe/views/currency'
import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import {
  bucketRows,
  fetchStripeRevenueByBucketFromStorage,
  type RevenueBuckets,
} from '../../stripe/views/live/revenue-by-bucket'
import { fetchProjectCharges } from './project-charges'
import {
  getConnectionProductFilter,
  getStripeAccountIdForConnection,
} from '../../stripe/views/storage-queries'
import type { OverviewDeps } from '../provider-call'

/**
 * Helper: sum stripe revenue across every Stripe connection (manual or
 * Connect) eligible for this project — 'revenue' in
 * `connections/connection-scope.ts`: `project_id = :projectId` OR
 * `project_id IS NULL` (Common, shared across all projects).
 *
 * NOTE on the Common include (unlike traffic, which excludes Common):
 * Stripe doesn't have the per-domain mixing problem
 * that the traffic providers do — Stripe charges are inherently
 * account-scoped (one Stripe account = one set of charges), and the
 * per-account dedup (`selectStripeAccounts`) keeps two
 * Common-scoped connections pointing at the same Stripe account from
 * double-counting. More importantly, the per-tile Stripe views
 * (`stripe_gross`, `stripe_gross_today`, MRR, Top Customers) fetch
 * via `connection_id` directly and ignore project scoping entirely —
 * if we filtered Common out HERE, the overview chart's revenue line
 * would silently disagree with every Stripe tile sitting next to it
 * on the same project page ($0 chart vs $1,781 tile). Matching the
 * tile behaviour wins over strict scoping for Stripe; users who
 * want strict per-project Stripe revenue can split a single account
 * into multiple connections with product filters (the storage layer
 * already supports that — see comment below).
 *
 * Reads from Supabase (`stripe_charges` + optionally `stripe_line_items`),
 * NOT the live Stripe API. Each eligible connection's per-connection
 * product filter is honoured — two connections for the same Stripe account
 * filtered to different product subsets contribute different amounts to
 * the same project (the project's total is their union). Connections to
 * the same account are merged per account by `selectStripeAccounts`, so a
 * charge is never counted twice.
 */
export async function fetchStripeRevenueForProject(
  deps: OverviewDeps,
  userId: string,
  projectId: string,
  dateFrom: string,
  dateTo: string,
  gran: BucketGranularity,
  tz: string,
): Promise<RevenueBuckets> {
  const conns = await deps.scope.resolveProjectConnections(userId, projectId, 'revenue')

  if (!conns || conns.length === 0) return { currency: null, buckets: [] }

  const collected = await collectStripeRevenue(deps, conns, dateFrom, dateTo, gran, tz, '')
  let { currency } = collected
  const accepted = [...collected.accepted]

  // Polar orders, bucketed the same way, on the one-currency rule.
  const polar = conns.filter(c => c.type === 'polar')
  if (polar.length > 0) {
    const charges = await fetchProjectCharges(deps, polar, dateFrom, dateTo, tz, ' (chart)')
    if (charges && charges.rows.length > 0 && acceptRevenueCurrency(deps.logger, currency, charges.currency, charges.connectionId)) {
      currency ??= charges.currency
      accepted.push(bucketRows(charges.rows, gran, dateFrom, tz))
    }
  }

  const merged = new Map<number, number>()
  for (const buckets of accepted) {
    for (const r of buckets) {
      merged.set(r.bucketUnix, (merged.get(r.bucketUnix) ?? 0) + r.value)
    }
  }
  return {
    currency,
    buckets: Array.from(merged.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([bucketUnix, value]) => ({ bucketUnix, value })),
  }
}

/**
 * True when an account's revenue may be added to a running total in
 * `current` (null = nothing added yet). Mismatched currencies are logged
 * and skipped instead of being summed.
 */
export function acceptRevenueCurrency(
  logger: Logger,
  current: string | null,
  incoming: string | null,
  connectionId: string,
): boolean {
  if (!current || !incoming || current === incoming) return true
  logger.warn(
    `Stripe connection ${connectionId} reports ${incoming}, total is in ${current} — left out (no FX conversion)`,
  )
  return false
}

/**
 * Workspace-wide Stripe revenue in major units (e.g. dollars) for the
 * date range, in the user's `tz` (same day boundaries as the visitors
 * total next to it). Same account / product-filter dedup as
 * `fetchStripeRevenueForProject`, but across every Stripe connection the
 * user owns (so Common accounts aren't counted once per project). Only
 * accounts in the first account's primary currency are added.
 */
export async function fetchStripeRevenueForWorkspace(
  deps: OverviewDeps,
  userId: string,
  dateFrom: string,
  dateTo: string,
  tz: string,
): Promise<{ total: number; currency: string | null }> {
  const { totals, currency } = await fetchStripeRevenueByPeriodForWorkspace(
    deps,
    userId,
    [{ from: dateFrom, to: dateTo }],
    tz,
  )
  return { total: totals[0], currency }
}

/**
 * `fetchStripeRevenueForWorkspace` for several periods that follow on from
 * each other. Read in one go, so they cover the same accounts and currency
 * and can be compared. `connected` = the user has Stripe at all.
 */
export async function fetchStripeRevenueByPeriodForWorkspace(
  deps: OverviewDeps,
  userId: string,
  periods: Period[],
  tz: string,
): Promise<{ totals: number[]; currency: string | null; connected: boolean }> {
  const { data: conns } = await deps.connectionsRepository.findStripeConnectionsForUser(userId)
  if (!conns || conns.length === 0) {
    return { totals: periods.map(() => 0), currency: null, connected: false }
  }

  // Daily buckets are enough — we only need the period sums, not the
  // chart series. Using 'daily' keeps the storage query cheap.
  const { currency, accepted } = await collectStripeRevenue(
    deps,
    conns,
    periods[0].from,
    periods[periods.length - 1].to,
    'daily',
    tz,
    ' (workspace)',
  )
  const starts = periods.map(p => Math.floor(localMidnightUtc(p.from, tz).getTime() / 1000))
  const cents = periods.map(() => 0)
  for (const r of accepted.flat()) {
    const index = starts.findLastIndex(start => r.bucketUnix >= start)
    cents[Math.max(index, 0)] += r.value
  }

  // Minor → major units of the total's currency (¥500 is 500, not 5).
  const divisor = minorUnits(currency)
  return { totals: cents.map(c => c / divisor), currency, connected: true }
}

/**
 * The per-connection pipeline both revenue totals share: resolve each
 * connection's Stripe account + product filter, dedup unfiltered
 * connections per account, fetch the stored revenue, and keep only
 * accounts in the first accepted currency. The lookups and the storage
 * fetches are independent per connection, so each stage runs them in
 * parallel; the dedup and currency decisions are then made in connection
 * order, exactly as a sequential loop would. A connection that throws is
 * logged (`failureSuffix` tags the log line) and skipped.
 */
async function collectStripeRevenue(
  deps: OverviewDeps,
  conns: { id: unknown }[],
  dateFrom: string,
  dateTo: string,
  gran: BucketGranularity,
  tz: string,
  failureSuffix: string,
): Promise<{ currency: string | null; accepted: RevenueBuckets['buckets'][] }> {
  const { selected } = await selectStripeAccounts(deps, conns, failureSuffix)

  const fetched = await Promise.all(
    selected.map(async ({ connectionId, accountId, productFilter }) => {
      try {
        const res = await fetchStripeRevenueByBucketFromStorage(
          deps.stripeRepository,
          accountId,
          dateFrom,
          dateTo,
          gran,
          productFilter,
          tz,
        )
        return { connectionId, res }
      } catch (err) {
        warnStripeFailed(deps.logger, connectionId, failureSuffix, err)
        return null
      }
    }),
  )

  // Accounts in a different primary currency than the first one are
  // left out rather than added (no FX — see stripe/views/currency.ts).
  let currency: string | null = null
  const accepted: RevenueBuckets['buckets'][] = []
  for (const f of fetched) {
    if (!f) continue
    if (!acceptRevenueCurrency(deps.logger, currency, f.res.currency, f.connectionId)) continue
    currency = currency ?? f.res.currency
    accepted.push(f.res.buckets)
  }
  return { currency, accepted }
}

export interface SelectedStripeAccount {
  connectionId: string
  accountId: string
  productFilter: string[]
}

function warnStripeFailed(logger: Logger, connectionId: unknown, suffix: string, err: unknown) {
  logger.warn(`Stripe connection ${String(connectionId)} failed${suffix}: ${String(err)}`)
}

/**
 * Which stored Stripe accounts to read for these connections, and with which
 * product filter — each account once, so nothing is counted twice:
 *   - any unfiltered connection to an account → the whole account;
 *   - only filtered ones → the union of their products.
 * (Adding a filtered connection on top of an unfiltered one — e.g. a Common
 * "all products" key plus a project key for product A — counted A twice.)
 * `failed` = connections that couldn't be resolved (logged and left out).
 */
export async function selectStripeAccounts(
  deps: Pick<OverviewDeps, 'connectionsRepository' | 'logger'>,
  conns: { id: unknown }[],
  failureSuffix = '',
): Promise<{ selected: SelectedStripeAccount[]; failed: number }> {
  let failed = 0
  const resolved = await Promise.all(
    conns.map(async (c): Promise<SelectedStripeAccount | null> => {
      try {
        const connectionId = c.id as string
        const accountId = await getStripeAccountIdForConnection(
          deps.connectionsRepository,
          connectionId,
        )
        if (!accountId) return null
        const productFilter = await getConnectionProductFilter(
          deps.connectionsRepository,
          connectionId,
        )
        return { connectionId, accountId, productFilter }
      } catch (err) {
        failed++
        warnStripeFailed(deps.logger, c.id, failureSuffix, err)
        return null
      }
    }),
  )

  // In connection order: the first connection of an account keeps its id
  // (used for logs and the overview's connection link).
  const byAccount = new Map<string, SelectedStripeAccount>()
  for (const r of resolved) {
    if (!r) continue
    const seen = byAccount.get(r.accountId)
    if (!seen) {
      byAccount.set(r.accountId, { ...r, productFilter: [...new Set(r.productFilter)] })
    } else if (seen.productFilter.length > 0) {
      // Empty = "all products", which already covers any other filter.
      seen.productFilter =
        r.productFilter.length === 0 ? [] : [...new Set([...seen.productFilter, ...r.productFilter])]
    }
  }
  return { selected: [...byAccount.values()], failed }
}
