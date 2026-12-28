import type { PolarSubscription } from './polar'

/** `GET /billing/subscription` (also returned by cancel / resume). */
export interface SubscriptionSummary {
  planId: string
  planName: string | null
  status:
    | 'none'
    | 'trialing'
    | 'active'
    | 'past_due'
    | 'canceled'
    | 'unpaid'
    | 'incomplete'
    | 'paused'
  /** While trialing: when the trial ends and the first charge happens. */
  trialEndsAt: string | null
  /** End of the current billing period (the trial's end while trialing). */
  currentPeriodEnd: string | null
  /** True when the subscription stops at `currentPeriodEnd` (cancelled, not yet ended). */
  cancelAtPeriodEnd: boolean
  /** When a scheduled cancellation takes effect, if any. */
  cancelAt: string | null
  /** Regular price per interval, before any intro discount. */
  priceCents: number | null
  currency: string | null
  interval: 'month' | 'year' | null
  /**
   * A paid plan set on the account without a Polar subscription (given by
   * hand, or left from the old Stripe billing): nothing to pay or cancel.
   */
  granted: boolean
}

function statusOf(status: string): SubscriptionSummary['status'] {
  switch (status) {
    case 'trialing':
    case 'active':
    case 'past_due':
    case 'canceled':
    case 'unpaid':
    case 'incomplete':
    case 'paused':
      return status
    // The first payment never went through.
    case 'incomplete_expired':
      return 'incomplete'
    // A trial that ended without becoming paid is over, like a cancellation.
    case 'trial_ended':
      return 'canceled'
    default:
      return 'incomplete'
  }
}

function isoOrNull(v: string | null | undefined): string | null {
  if (!v) return null
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

/** The product's regular fixed price (before the intro discount), else what the subscription charges. */
function regularPrice(sub: PolarSubscription): { cents: number | null; currency: string | null } {
  for (const price of sub.prices ?? []) {
    const p = price as {
      amount_type?: string
      price_amount?: number
      price_currency?: string
      is_archived?: boolean
    }
    if (p.amount_type === 'fixed' && typeof p.price_amount === 'number' && !p.is_archived) {
      return {
        cents: p.price_amount,
        currency: (p.price_currency ?? sub.currency ?? null)?.toLowerCase() ?? null,
      }
    }
  }
  return {
    cents: typeof sub.amount === 'number' ? sub.amount : null,
    currency: sub.currency ? sub.currency.toLowerCase() : null,
  }
}

/** Wire shape from a Polar subscription (null = none). */
export function toSubscriptionSummary(
  planId: string,
  planName: string | null,
  sub: PolarSubscription | null,
  now: number = Date.now(),
): SubscriptionSummary {
  if (!sub) {
    return {
      planId,
      planName,
      status: 'none',
      trialEndsAt: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      cancelAt: null,
      priceCents: null,
      currency: null,
      interval: null,
      // A paid plan with no subscription behind it was given, not bought.
      granted: planId !== 'free',
      ...(planId !== 'free' ? { status: 'active' as const } : {}),
    }
  }
  const cancelAtPeriodEnd = sub.cancel_at_period_end === true && !sub.ended_at
  const trialEnd = isoOrNull(sub.trial_end)
  const inTrial = sub.status === 'trialing' || (trialEnd !== null && Date.parse(trialEnd) > now)
  // A cancellation scheduled for the period end can read `canceled` before
  // the end: it still runs until then, so it reads like Stripe's did —
  // active (or trialing) + cancelAtPeriodEnd.
  const status: SubscriptionSummary['status'] =
    sub.status === 'canceled' && cancelAtPeriodEnd
      ? inTrial
        ? 'trialing'
        : 'active'
      : statusOf(sub.status)
  const periodEnd = isoOrNull(sub.current_period_end)
  const price = regularPrice(sub)
  const interval = sub.recurring_interval
  return {
    planId,
    planName,
    status,
    trialEndsAt: status === 'trialing' ? trialEnd : null,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd,
    cancelAt: cancelAtPeriodEnd ? (isoOrNull(sub.ends_at) ?? periodEnd) : null,
    priceCents: price.cents,
    currency: price.currency,
    interval: interval === 'month' || interval === 'year' ? interval : null,
    granted: false,
  }
}
