import type { Logger } from '@nestjs/common'
import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import {
  fetchStripeRevenueByBucketFromStorage,
  type RevenueBuckets,
} from '../../stripe/views/live/revenue-by-bucket'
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
 * per-account dedup below (`accountsCoveredUnfiltered`) keeps two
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
 * the same project (sum of both is the project's total). Two connections
 * pointing at the same account with NO product filter produce duplicate
 * rows for every charge — to avoid this, we dedup by `stripe_account_id`
 * within the unfiltered set: only the first unfiltered connection per
 * account contributes its rows. Filtered connections always contribute.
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

  const { currency, accepted } = await collectStripeRevenue(
    deps,
    conns,
    dateFrom,
    dateTo,
    gran,
    tz,
    '',
  )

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
  const { data: conns } = await deps.connectionsRepository.findStripeConnectionsForUser(userId)
  if (!conns || conns.length === 0) return { total: 0, currency: null }

  // Daily buckets are enough — we only need the period sum, not the
  // chart series. Using 'daily' keeps the storage query cheap.
  const gran: BucketGranularity = 'daily'
  const { currency, accepted } = await collectStripeRevenue(
    deps,
    conns,
    dateFrom,
    dateTo,
    gran,
    tz,
    ' (workspace)',
  )
  let sumCents = 0
  for (const buckets of accepted) {
    for (const r of buckets) sumCents += r.value
  }

  // Minor → major units. /100 is right for two-decimal currencies; zero-
  // decimal ones (JPY, KRW…) would need /1 — not handled yet.
  return { total: sumCents / 100, currency }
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
 * product filter. Unfiltered connections to the same account count once;
 * filtered ones always contribute. `failed` = connections that couldn't be
 * resolved (logged and left out).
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

  const accountsCoveredUnfiltered = new Set<string>()
  const selected: SelectedStripeAccount[] = []
  for (const r of resolved) {
    if (!r) continue
    if (r.productFilter.length === 0) {
      // Unfiltered = "all products". Avoid double-counting if two
      // unfiltered connections cover the same account.
      if (accountsCoveredUnfiltered.has(r.accountId)) continue
      accountsCoveredUnfiltered.add(r.accountId)
    }
    selected.push(r)
  }
  return { selected, failed }
}
