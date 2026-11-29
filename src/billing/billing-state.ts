/**
 * Pure decision logic for the billing webhook — kept free of Stripe /
 * Supabase calls so it can be unit-tested (`billing-state.spec.ts`).
 *
 * Subscription status → effect on `accounts.plan_id`:
 *
 *   active, trialing      → GRANT  the subscription's plan
 *   past_due              → KEEP   whatever the account has now. Stripe is
 *                                  retrying the failed payment (Smart
 *                                  Retries / dunning); we give the user that
 *                                  grace window instead of locking them out
 *                                  on the first failed card charge. When
 *                                  retries run out Stripe moves the sub to
 *                                  `unpaid` or `canceled` (per the dashboard
 *                                  setting) and that event revokes. A
 *                                  past_due sub never GRANTS a plan it
 *                                  wasn't already giving.
 *   unpaid, incomplete,   → REVOKE (back to free) — but only when it's the
 *   incomplete_expired,            account's current subscription; a
 *   canceled, paused               non-current sub (e.g. an abandoned
 *                                  checkout) must not downgrade an account
 *                                  that's paying through another one.
 *   anything else         → KEEP (unknown future status: don't guess)
 */

export type SubscriptionEffect = 'grant' | 'keep' | 'revoke'

const GRANTING = new Set(['active', 'trialing'])
const KEEPING = new Set(['past_due'])
const REVOKING = new Set(['unpaid', 'incomplete', 'incomplete_expired', 'canceled', 'paused'])

export function subscriptionEffect(status: string): SubscriptionEffect {
  if (GRANTING.has(status)) return 'grant'
  if (KEEPING.has(status)) return 'keep'
  if (REVOKING.has(status)) return 'revoke'
  return 'keep'
}

export type BillingAction =
  | { kind: 'set_plan' }
  | { kind: 'revert_to_free' }
  | { kind: 'ignore'; reason: string }

/**
 * What to do with one subscription event for one account.
 *
 * `currentSubscriptionId` is `accounts.stripe_subscription_id` (null when
 * the account has none — which also covers plans set by hand, e.g. the
 * manual `UPDATE accounts SET plan_id = 'pro'` exemption: those are never
 * reverted by a webhook because no subscription "owns" them).
 */
export function decideSubscriptionAction(input: {
  eventType: string
  status: string
  subscriptionId: string
  currentSubscriptionId: string | null
}): BillingAction {
  const isCurrent = input.currentSubscriptionId === input.subscriptionId

  if (input.eventType === 'customer.subscription.deleted') {
    return isCurrent
      ? { kind: 'revert_to_free' }
      : { kind: 'ignore', reason: 'deleted subscription is not the account\'s current one' }
  }

  switch (subscriptionEffect(input.status)) {
    case 'grant':
      return { kind: 'set_plan' }
    case 'revoke':
      return isCurrent
        ? { kind: 'revert_to_free' }
        : { kind: 'ignore', reason: `status ${input.status} on a non-current subscription` }
    default:
      return { kind: 'ignore', reason: `status ${input.status} keeps the current plan` }
  }
}

/**
 * True when an event is older than the last one applied to the account,
 * i.e. Stripe delivered it out of order and applying it would roll the
 * account back. Both values are Stripe `event.created` unix seconds;
 * `lastAppliedCreated` is `accounts.stripe_last_event_created` (null when
 * nothing has been recorded yet, or the column isn't there).
 *
 * Equal timestamps are NOT stale: `event.created` has 1-second resolution
 * and Stripe often emits created + updated in the same second, so ties
 * are applied in arrival order.
 */
export function isStaleEvent(eventCreated: number, lastAppliedCreated: number | null | undefined): boolean {
  if (lastAppliedCreated == null || !Number.isFinite(lastAppliedCreated)) return false
  return eventCreated < lastAppliedCreated
}
