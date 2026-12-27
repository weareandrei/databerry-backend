import {
  stripeCredentialTableForType,
  type ConnectionsRepository,
} from '../../connections/connections.repository'
import { Logger } from '@nestjs/common'
import { fetchAllPages } from '../../common/paginate'
import { isMissingColumnError } from '../../common/schema-compat'
import { localMidnightUtc } from '../../common/tz'
import type { StripeRepository } from '../stripe.repository'
import { pickPrimaryCurrency, splitByCurrency } from './currency'
import {
  subItemsTouchProducts,
  type PersistedSubItem,
} from '../sync/mrr.helper'

/**
 * `YYYY-MM-DD` + 1 day, as `YYYY-MM-DD`. Used as the exclusive upper bound
 * of a charge-date range — together with `localMidnightUtc` this gives us
 * a half-open `[from, toExclusive)` interval whose endpoints sit at the
 * user's local midnight rather than UTC midnight.
 */
function addOneDay(yyyymmdd: string): string {
  const [y, m, d] = yyyymmdd.split('-').map(n => parseInt(n, 10))
  // Date.UTC handles month/year rollover for us.
  const next = new Date(Date.UTC(y, m - 1, d + 1))
  const yy = next.getUTCFullYear()
  const mm = String(next.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(next.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

const logger = new Logger('StripeStorageQueries')

export interface ChargeRow {
  amount: number
  created: string // ISO timestamp
  currency: string // lower-case ISO code, e.g. 'usd'
  customerId: string | null
}

/**
 * Charges for one account, already reduced to the account's primary
 * currency (see `currency.ts`). `currency` is null only when there are no
 * charges and the account's default currency isn't known.
 */
export interface ChargeSet {
  rows: ChargeRow[]
  currency: string | null
}

/**
 * Resolve the stripe_account_id behind a connection (manual or OAuth).
 * Returns null if the connection isn't a Stripe one or the column hasn't
 * been populated yet.
 */
export async function getStripeAccountIdForConnection(
  connectionsRepo: ConnectionsRepository,
  connectionId: string,
): Promise<string | null> {
  const { data: conn } = await connectionsRepo.findTypeByConnectionId(connectionId)

  if (!conn) return null
  const type = conn.type as string
  const table = stripeCredentialTableForType(type)
  if (!table) return null

  const { data } = await connectionsRepo.findStripeAccountId(connectionId, table)
  return (data?.stripe_account_id as string | null) ?? null
}

/**
 * Returns the connection's product filter as a list of product IDs.
 * Empty list means "no filter" (i.e. all products) — caller should NOT add a
 * `WHERE product_id IN (...)` clause when the list is empty.
 *
 * Storage: a `tracked_product_ids TEXT[]` column on the credential row
 * (`connections_stripe` for OAuth, `connections_stripe_manual` for API keys).
 * `'{}'` (empty array) is the "all products" sentinel — same convention the
 * old `connection_stripe_products` junction had with zero rows.
 */
export async function getConnectionProductFilter(
  connectionsRepo: ConnectionsRepository,
  connectionId: string,
): Promise<string[]> {
  const { data: conn } = await connectionsRepo.findTypeByConnectionId(connectionId)

  if (!conn) return []
  const table = stripeCredentialTableForType(conn.type as string)
  if (!table) return []

  const { data, error } = await connectionsRepo.findTrackedProductIds(
    connectionId,
    table,
  )

  if (error) throw new Error(`${table} tracked_product_ids read: ${error.message}`)
  return (data?.tracked_product_ids as string[] | null) ?? []
}

/**
 * `stripe_accounts.default_currency`, or null when unknown / the column
 * isn't there yet (scripts/2026-12-stripe-default-currency.sql).
 */
export async function getAccountDefaultCurrency(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
): Promise<string | null> {
  const { data, error } = await stripeRepo.findAccountDefaultCurrency(stripeAccountId)
  if (error) {
    if (!isMissingColumnError(error)) {
      logger.warn(`stripe_accounts default_currency read failed: ${error.message}`)
    }
    return null
  }
  return ((data?.default_currency as string | null) ?? null)?.toLowerCase() ?? null
}

/**
 * Why an account's stored numbers may be incomplete, for tiles to say so
 * instead of showing a bare 0:
 *   - `importing`: the first 90-day import hasn't finished (or failed and
 *     is being retried) — totals cover only what's in so far;
 *   - `missingPermissions`: resources the key can't read (see
 *     `ensure-synced.helper.ts`), e.g. 'subscriptions' → MRR can't be known.
 * Never throws; unknown reads as "nothing wrong".
 */
export interface AccountDataState {
  importing: boolean
  missingPermissions: string[]
}

export async function getAccountDataState(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
): Promise<AccountDataState> {
  const [info, missing] = await Promise.all([
    stripeRepo.findBackfillInfo(stripeAccountId),
    stripeRepo.findMissingPermissions(stripeAccountId),
  ])
  if (missing.error && !isMissingColumnError(missing.error)) {
    logger.warn(`stripe_accounts missing_permissions read failed: ${missing.error.message}`)
  }
  const status = (info.data?.backfill_status as string | null) ?? null
  return {
    importing: !info.error && !!info.data && status !== 'complete',
    missingPermissions: missing.error
      ? []
      : ((missing.data?.missing_permissions as string[] | null) ?? []),
  }
}

/**
 * Every succeeded charge for an account over [dateFrom, dateTo] (inclusive
 * both ends, local dates in `tz`), paged through in full. When
 * `productIds` is non-empty, reads line items for those products instead
 * and only counts the portion of each charge attributed to them (so a $30
 * charge with one $20 line item for product A and one $10 line item for
 * product B sums as $20 when filtered to A).
 *
 * Returns charge-level rows (not line-item rows), with `amount` already
 * adjusted for the product filter when applicable, and ONLY in the
 * account's primary currency — other currencies are dropped and logged
 * (see `currency.ts` for why we don't add them). This shape lets
 * downstream bucket-stitching code stay agnostic to whether a filter is
 * active.
 *
 * Important: charges with NO line items (raw PaymentIntents → "unattributed")
 * are excluded when a product filter is active, because we can't attribute
 * them. They DO appear in unfiltered queries.
 */
export async function fetchAccountCharges(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
  dateFrom: string,
  dateTo: string,
  productIds: string[] = [],
  tz: string = 'UTC',
): Promise<ChargeSet> {
  const fromISO = localMidnightUtc(dateFrom, tz).toISOString()
  const toExclusiveISO = localMidnightUtc(addOneDay(dateTo), tz).toISOString()

  let all: ChargeRow[]
  if (productIds.length === 0) {
    const data = await fetchAllPages((from, to) =>
      stripeRepo.findSucceededChargesInRange(stripeAccountId, fromISO, toExclusiveISO, { from, to }),
    ).catch(err => {
      throw new Error(`stripe_charges read: ${String(err instanceof Error ? err.message : err)}`)
    })
    all = data.map(r => ({
      amount: Number(r.amount),
      created: r.created as string,
      currency: String(r.currency ?? '').toLowerCase(),
      customerId: (r.customer_id as string | null) ?? null,
    }))
  } else {
    const liRows = await fetchAllPages((from, to) =>
      stripeRepo.findSucceededLineItemsInRange(
        stripeAccountId,
        productIds,
        fromISO,
        toExclusiveISO,
        { from, to },
      ),
    ).catch(err => {
      throw new Error(`stripe_line_items read: ${String(err instanceof Error ? err.message : err)}`)
    })

    // Collapse line items back to one row per charge.
    const byCharge = new Map<string, ChargeRow>()
    for (const li of liRows) {
      const embedded = li.stripe_charges as unknown
      const charge = (Array.isArray(embedded) ? embedded[0] : embedded) as
        | { created: string; currency: string; customer_id: string | null }
        | undefined
      if (!charge) continue
      const id = li.charge_id as string
      const existing = byCharge.get(id)
      if (existing) {
        existing.amount += Number(li.amount)
      } else {
        byCharge.set(id, {
          amount: Number(li.amount),
          created: charge.created,
          currency: String(charge.currency ?? '').toLowerCase(),
          customerId: charge.customer_id ?? null,
        })
      }
    }
    all = Array.from(byCharge.values())
  }

  const accountDefault = await getAccountDefaultCurrency(stripeRepo, stripeAccountId)
  const currency = pickPrimaryCurrency(all, accountDefault)
  const { kept, excluded } = splitByCurrency(all, currency)
  if (excluded.length > 0) {
    logger.warn(
      `account ${stripeAccountId}: left ${excluded
        .map(e => `${e.count} ${e.currency} charge(s)`)
        .join(', ')} out of the ${currency} total (no FX conversion)`,
    )
  }
  return { rows: kept, currency }
}

export interface ActiveSubsAndMrrResult {
  activeSubs: number
  mrrCents: number
  currency: string | null
}

const ACTIVE_STATUSES = ['active', 'trialing'] as const

/**
 * Active-subs count + total MRR (cents). Both metrics share a query because
 * they read the same row set; splitting them would double the I/O for no
 * gain. Applies the per-connection product filter when `productIds` is
 * non-empty: a sub counts iff at least one of its items references one of
 * `productIds`.
 */
export async function fetchActiveSubsAndMrr(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
  productIds: string[] = [],
): Promise<ActiveSubsAndMrrResult> {
  const data = await fetchAllPages((from, to) =>
    stripeRepo.findActiveSubscriptions(
      stripeAccountId,
      ACTIVE_STATUSES as unknown as string[],
      { from, to },
    ),
  ).catch(err => {
    throw new Error(`stripe_subscriptions read (mrr): ${String(err instanceof Error ? err.message : err)}`)
  })

  const matching = productIds.length === 0
    ? data
    : data.filter(r =>
        subItemsTouchProducts((r.items as PersistedSubItem[] | null) ?? [], productIds),
      )

  // MRR is summed in the account's primary currency only (see currency.ts);
  // the active-subs COUNT includes every currency.
  const withAmounts = matching.map(r => ({
    currency: String(r.currency ?? '').toLowerCase(),
    amount: Number(r.monthly_amount_cents) || 0,
  }))
  const currency = pickPrimaryCurrency(
    withAmounts,
    await getAccountDefaultCurrency(stripeRepo, stripeAccountId),
  )
  const { kept } = splitByCurrency(withAmounts, currency)
  const mrr = kept.reduce((sum, r) => sum + r.amount, 0)
  return { activeSubs: matching.length, mrrCents: mrr, currency }
}

export interface TopCustomerRow {
  customerId: string
  name: string | null
  email: string | null
  addressCountry: string | null
  addressCity: string | null
  amountCents: number
}

/**
 * Top N customers by gross revenue over [dateFrom, dateTo]. Reuses
 * `fetchAccountCharges` so the per-connection product filter and the
 * primary-currency rule apply for free — the returned charge rows already
 * have the right amount-attribution shape regardless of whether a filter
 * is active.
 *
 * Charges with no `customer_id` (raw PaymentIntents made without a customer
 * attached) are skipped — they can't be aggregated by customer. They DO
 * still count in the existing revenue tiles.
 */
export async function fetchTopCustomers(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
  productIds: string[],
  dateFrom: string,
  dateTo: string,
  limit = 10,
  tz: string = 'UTC',
): Promise<{ customers: TopCustomerRow[]; currency: string | null }> {
  // Same rows (paged, product-filtered, primary currency only) as the
  // revenue tiles, so the list always agrees with them.
  const { rows, currency } = await fetchAccountCharges(
    stripeRepo,
    stripeAccountId,
    dateFrom,
    dateTo,
    productIds,
    tz,
  )

  const sumByCustomer = new Map<string, number>()
  for (const r of rows) {
    if (!r.customerId) continue
    sumByCustomer.set(r.customerId, (sumByCustomer.get(r.customerId) ?? 0) + r.amount)
  }

  if (sumByCustomer.size === 0) return { customers: [], currency }

  const ranked = Array.from(sumByCustomer.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)

  const ids = ranked.map(([cid]) => cid)
  const { data: custRows, error: custErr } = await stripeRepo.findCustomersByIds(ids)
  if (custErr) throw new Error(`stripe_customers read: ${custErr.message}`)

  interface CustomerMeta {
    name: string | null
    email: string | null
    addressCountry: string | null
    addressCity: string | null
  }
  const byId = new Map<string, CustomerMeta>()
  for (const c of custRows ?? []) {
    byId.set(c.id as string, {
      name: (c.name as string | null) ?? null,
      email: (c.email as string | null) ?? null,
      addressCountry: (c.address_country as string | null) ?? null,
      addressCity: (c.address_city as string | null) ?? null,
    })
  }

  const customers = ranked.map(([customerId, amountCents]) => {
    const meta = byId.get(customerId)
    return {
      customerId,
      name: meta?.name ?? null,
      email: meta?.email ?? null,
      addressCountry: meta?.addressCountry ?? null,
      addressCity: meta?.addressCity ?? null,
      amountCents,
    }
  })
  return { customers, currency }
}

export interface ChurnRateResult {
  churnRate: number
  canceled30d: number
  activeNow: number
}

/**
 * Approximate 30-day churn rate. Defined as
 *
 *   canceled_in_last_30d / (active_now + canceled_in_last_30d)
 *
 * which trades exactness for simplicity — a real cohort churn would need
 * point-in-time historical state we don't yet capture. Good enough for a
 * dashboard tile; an honest follow-up belongs in its own change.
 *
 * Returns 0 when there are no relevant subs (so the tile renders "0.0%"
 * instead of NaN).
 *
 * v1 limitation: ignores the per-connection product filter. Subscription
 * churn under a product filter has a tricky definition ("did this customer
 * churn from Product A specifically, or just the account?") and isn't
 * worth designing without real user signal.
 */
export async function fetchChurnRate30d(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
): Promise<ChurnRateResult> {
  const thirtyDaysAgoISO = new Date(Date.now() - 30 * 86_400_000).toISOString()

  const [activeRes, canceledRes] = await Promise.all([
    stripeRepo.countActiveSubscriptions(
      stripeAccountId,
      ACTIVE_STATUSES as unknown as string[],
    ),
    stripeRepo.countCanceledSubscriptionsSince(stripeAccountId, thirtyDaysAgoISO),
  ])

  if (activeRes.error) throw new Error(`stripe_subscriptions count active: ${activeRes.error.message}`)
  if (canceledRes.error) {
    throw new Error(`stripe_subscriptions count canceled: ${canceledRes.error.message}`)
  }

  const activeNow = activeRes.count ?? 0
  const canceled30d = canceledRes.count ?? 0
  const denom = activeNow + canceled30d
  const churnRate = denom === 0 ? 0 : canceled30d / denom

  return { churnRate, canceled30d, activeNow }
}
