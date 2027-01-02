import { fetchAllPages } from '../../common/paginate'
import type { Period } from '../../common/periods'
import { addDaysToDateStr, localMidnightUtc } from '../../common/tz'
import {
  minorUnits,
  pickPrimaryCurrency,
  splitByCurrency,
} from '../../stripe/views/currency'
import {
  getAccountDataState,
  getAccountDefaultCurrency,
} from '../../stripe/views/storage-queries'
import { subItemsTouchProducts, type PersistedSubItem } from '../../stripe/sync/mrr.helper'
import type { OverviewSubscriptionsResponse, OverviewTopCustomer } from '../overview-types'
import type { OverviewDeps } from '../provider-call'
import { fetchProjectCharges, type ProjectCharges } from './project-charges'
import {
  acceptRevenueCurrency,
  selectStripeAccounts,
  type SelectedStripeAccount,
} from './stripe-revenue'

const TOP_CUSTOMERS = 5

/** What counts as a subscriber today, as in the Stripe widgets. */
const ACTIVE = ['active', 'trialing']
/** Stopped paying without cancelling: not counted today, but they were. */
const LAPSED = ['past_due', 'unpaid']

export interface StoredSubscription {
  status: string
  /** ISO timestamps. */
  created: string
  cancelledAt: string | null
  monthlyCents: number
  currency: string
}

export interface SubscriptionTotals {
  mrrCents: number
  previousMrrCents: number
  subscribers: number
  /** Subscribers at `start`. */
  previousSubscribers: number
  cancelled: number
}

/**
 * Today's monthly revenue and what it was at `start`. We keep no history, so
 * the earlier figure is rebuilt from when each subscription began and was
 * cancelled, at the price it has now.
 */
export function summarizeSubscriptions(
  subs: StoredSubscription[],
  currency: string | null,
  start: Date,
  endExclusive: Date,
): SubscriptionTotals {
  const inCurrency = (rows: StoredSubscription[]) =>
    splitByCurrency(
      rows.map(s => ({ currency: s.currency, amount: s.monthlyCents })),
      currency,
    ).kept.reduce((sum, r) => sum + r.amount, 0)
  const cancelledAt = (s: StoredSubscription) =>
    s.cancelledAt ? Date.parse(s.cancelledAt) : null

  const active = subs.filter(s => ACTIVE.includes(s.status))
  const before = subs.filter(s => {
    if (Date.parse(s.created) >= start.getTime()) return false
    if (ACTIVE.includes(s.status) || LAPSED.includes(s.status)) return true
    return s.status === 'canceled' && (cancelledAt(s) ?? 0) >= start.getTime()
  })
  const cancelled = subs.filter(s => {
    const at = cancelledAt(s)
    return at !== null && at >= start.getTime() && at < endExclusive.getTime()
  })
  return {
    mrrCents: inCurrency(active),
    previousMrrCents: inCurrency(before),
    subscribers: active.length,
    previousSubscribers: before.length,
    cancelled: cancelled.length,
  }
}

/** Monthly revenue, subscribers and who pays most: the Subscriptions block. */
export async function fetchSubscriptions(
  deps: OverviewDeps,
  userId: string,
  projectId: string,
  range: Period,
  tz: string,
): Promise<OverviewSubscriptionsResponse> {
  const conns = await deps.scope.resolveProjectConnections(userId, projectId, 'revenue')
  const [stripeTotals, polarTotals, charges] = await Promise.all([
    fetchSubscriptionTotals(deps, conns, range, tz),
    fetchPolarSubscriptionTotals(deps, conns, range, tz),
    fetchProjectCharges(deps, conns, range.from, range.to, tz, ' (top customers)'),
  ])
  const totals = mergeTotals(deps, stripeTotals, polarTotals)
  const divisor = minorUnits(totals?.currency ?? null)
  return {
    connected: conns.length > 0,
    mrr: totals && totals.mrrCents / divisor,
    previousMrr: totals && totals.previousMrrCents / divisor,
    subscribers: totals && totals.subscribers,
    cancelled: totals && totals.cancelled,
    currency: totals?.currency ?? charges?.currency ?? null,
    topCustomers: charges && !charges.failed ? await fetchTopCustomers(deps, charges) : [],
  }
}

/** Summed over the given Stripe connections' accounts; null = no Stripe, or not all of it could be read. */
export async function fetchSubscriptionTotals(
  deps: OverviewDeps,
  conns: { id: string }[],
  { from, to }: Period,
  tz: string,
): Promise<(SubscriptionTotals & { currency: string | null }) | null> {
  const { selected, failed } = await selectStripeAccounts(deps, conns, ' (subscriptions)')
  if (selected.length === 0 || failed > 0) return null
  const start = localMidnightUtc(from, tz)
  const endExclusive = localMidnightUtc(addDaysToDateStr(to, 1), tz)

  try {
    // A key that can't read subscriptions has none stored: that's an
    // unknown MRR, not $0 (the connection is marked needs_setup).
    const states = await Promise.all(
      selected.map(a => getAccountDataState(deps.stripeRepository, a.accountId)),
    )
    if (states.some(s => s.missingPermissions.includes('subscriptions'))) return null

    const accounts = await Promise.all(
      selected.map(async account => {
        const subs = await fetchStoredSubscriptions(deps, account, start)
        const currency = pickPrimaryCurrency(
          subs.map(s => ({ currency: s.currency, amount: s.monthlyCents })),
          await getAccountDefaultCurrency(deps.stripeRepository, account.accountId),
        )
        return { account, subs, currency }
      }),
    )
    const out = { mrrCents: 0, previousMrrCents: 0, subscribers: 0, previousSubscribers: 0, cancelled: 0 }
    let currency: string | null = null
    for (const a of accounts) {
      const { connectionId } = a.account
      if (!acceptRevenueCurrency(deps.logger, currency, a.currency, connectionId)) continue
      currency ??= a.currency
      const t = summarizeSubscriptions(a.subs, a.currency, start, endExclusive)
      out.mrrCents += t.mrrCents
      out.previousMrrCents += t.previousMrrCents
      out.subscribers += t.subscribers
      out.previousSubscribers += t.previousSubscribers
      out.cancelled += t.cancelled
    }
    return { ...out, currency }
  } catch (err) {
    deps.logger.warn(`subscriptions read failed: ${String(err)}`)
    return null
  }
}

/** Those running now plus those cancelled since `start`: all that's needed to look back. */
async function fetchStoredSubscriptions(
  { stripeRepository }: OverviewDeps,
  { accountId, productFilter }: SelectedStripeAccount,
  start: Date,
): Promise<StoredSubscription[]> {
  const [running, cancelled] = await Promise.all([
    fetchAllPages((from, to) =>
      stripeRepository.findSubscriptionsByStatus(accountId, [...ACTIVE, ...LAPSED], { from, to }),
    ),
    fetchAllPages((from, to) =>
      stripeRepository.findSubscriptionsCancelledSince(accountId, start.toISOString(), {
        from,
        to,
      }),
    ),
  ])
  // A subscription set to end later is still running and already has a cancel date.
  const byId = new Map([...running, ...cancelled].map(r => [r.id as string, r]))
  return [...byId.values()]
    .filter(r => subItemsTouchProducts((r.items as PersistedSubItem[] | null) ?? [], productFilter))
    .map(r => ({
      status: r.status as string,
      created: r.created as string,
      cancelledAt: (r.canceled_at as string | null) ?? null,
      monthlyCents: Number(r.monthly_amount_cents) || 0,
      currency: String(r.currency ?? '').toLowerCase(),
    }))
}

async function fetchTopCustomers(
  deps: OverviewDeps,
  charges: ProjectCharges,
): Promise<OverviewTopCustomer[]> {
  const paid = new Map<string, number>()
  for (const r of charges.rows) {
    if (r.customerId) paid.set(r.customerId, (paid.get(r.customerId) ?? 0) + r.amount)
  }
  const top = [...paid].sort((a, b) => b[1] - a[1]).slice(0, TOP_CUSTOMERS)
  if (top.length === 0) return []

  // Stripe names are stored; Polar sends them with each payment.
  const stripeIds = top.map(([id]) => id).filter(id => !id.startsWith('polar:'))
  const { data, error } = stripeIds.length
    ? await deps.stripeRepository.findCustomersByIds(stripeIds)
    : { data: [], error: null }
  if (error) deps.logger.warn(`stripe_customers read failed: ${error.message}`)
  const known = new Map<string, { name?: unknown; email?: unknown }>(
    (data ?? []).map(c => [c.id as string, c]),
  )
  for (const r of charges.rows) {
    if (r.customerId?.startsWith('polar:') && !known.has(r.customerId))
      known.set(r.customerId, { name: r.customerName ?? null, email: r.customerEmail ?? null })
  }
  const divisor = minorUnits(charges.currency)
  return top.map(([id, amount]) => {
    const email = (known.get(id)?.email as string | null) || null
    return {
      id,
      name: (known.get(id)?.name as string | null) || email || 'Unnamed customer',
      email,
      paid: amount / divisor,
    }
  })
}

type Totals = SubscriptionTotals & { currency: string | null }

/** Polar subscriptions of the project's Polar connections; null = none, or one couldn't be read. */
async function fetchPolarSubscriptionTotals(
  deps: OverviewDeps,
  conns: { id: string; type?: string }[],
  { from, to }: Period,
  tz: string,
): Promise<Totals | null> {
  const polar = conns.filter(c => c.type === 'polar')
  if (polar.length === 0 || !deps.polar) return null
  const start = localMidnightUtc(from, tz)
  const end = localMidnightUtc(addDaysToDateStr(to, 1), tz)
  let out: Totals | null = null
  for (const c of polar) {
    try {
      const t = await deps.polar.subscriptionTotals(c.id, start, end)
      await deps.health.markOk(c.id)
      out = mergeTotals(deps, out, t)
    } catch (err) {
      deps.logger.warn(`Polar subscriptions ${c.id} failed: ${String(err)}`)
      await deps.health.markFailure(c.id, err)
      return null
    }
  }
  return out
}

/** Two sources' totals added up when they share a currency; otherwise the first wins. */
function mergeTotals(deps: OverviewDeps, a: Totals | null, b: Totals | null): Totals | null {
  if (!a) return b
  if (!b) return a
  if (a.currency && b.currency && a.currency !== b.currency) {
    deps.logger.warn(`Subscriptions in ${b.currency} left out of a total in ${a.currency} (no FX conversion)`)
    return a
  }
  return {
    mrrCents: a.mrrCents + b.mrrCents,
    previousMrrCents: a.previousMrrCents + b.previousMrrCents,
    subscribers: a.subscribers + b.subscribers,
    previousSubscribers: a.previousSubscribers + b.previousSubscribers,
    cancelled: a.cancelled + b.cancelled,
    currency: a.currency ?? b.currency,
  }
}
