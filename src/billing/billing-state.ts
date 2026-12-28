/**
 * Pure decision logic for the Polar billing webhook — kept free of Polar /
 * Supabase calls so it can be unit-tested (`billing-state.spec.ts`).
 *
 * Subscription state → effect on `accounts.plan_id`:
 *
 *   active, trialing      → GRANT  the subscription's plan
 *   past_due              → KEEP   whatever the account has now. Polar is
 *                                  retrying the failed payment (dunning);
 *                                  we give the user that grace window
 *                                  instead of locking them out on the
 *                                  first failed charge. When retries run
 *                                  out Polar revokes the subscription and
 *                                  that event downgrades. A past_due sub
 *                                  never GRANTS a plan it wasn't already
 *                                  giving.
 *   canceled, not ended   → KEEP   Polar's "cancel at period end": access
 *                                  stays until `ends_at`, when Polar sends
 *                                  `subscription.revoked`.
 *   canceled + ended_at,  → REVOKE (back to free) — but only when it's the
 *   trial_ended, unpaid,           account's current subscription; a
 *   incomplete,                    non-current sub (e.g. an abandoned
 *   incomplete_expired,            checkout) must not downgrade an account
 *   paused                         that's paying through another one.
 *   `subscription.revoked` → REVOKE (current subscription only), whatever
 *                            the status says: access ends now.
 *   anything else          → KEEP (unknown future status: don't guess)
 */

export type SubscriptionEffect = 'grant' | 'keep' | 'revoke'

const GRANTING = new Set(['active', 'trialing'])
const KEEPING = new Set(['past_due'])
const REVOKING = new Set(['trial_ended', 'unpaid', 'incomplete', 'incomplete_expired', 'paused'])

export function subscriptionEffect(
  status: string,
  endedAt: string | null = null,
): SubscriptionEffect {
  if (GRANTING.has(status)) return 'grant'
  if (KEEPING.has(status)) return 'keep'
  // Polar marks a subscription `canceled` as soon as it's set to stop at the
  // period end; it has only ended once `ended_at` is set.
  if (status === 'canceled') return endedAt ? 'revoke' : 'keep'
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
 * `currentSubscriptionId` is `accounts.polar_subscription_id` (null when
 * the account has none — which also covers plans set by hand, e.g. the
 * manual `UPDATE accounts SET plan_id = 'pro'` exemption: those are never
 * reverted by a webhook because no subscription "owns" them).
 */
export function decideSubscriptionAction(input: {
  eventType: string
  status: string
  endedAt?: string | null
  subscriptionId: string
  currentSubscriptionId: string | null
}): BillingAction {
  const isCurrent = input.currentSubscriptionId === input.subscriptionId

  if (input.eventType === 'subscription.revoked') {
    return isCurrent
      ? { kind: 'revert_to_free' }
      : { kind: 'ignore', reason: "revoked subscription is not the account's current one" }
  }

  switch (subscriptionEffect(input.status, input.endedAt ?? null)) {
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

function toMs(v: string | null | undefined): number | null {
  if (!v) return null
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : t
}

/**
 * True when an event describes an older state than the last one applied to
 * the account, i.e. Polar delivered it out of order and applying it would
 * roll the account back. `eventAt` is the subscription's `modified_at`
 * (else the event timestamp); `lastAppliedAt` is
 * `accounts.billing_last_event_at` (null when nothing has been recorded).
 *
 * Equal times are NOT stale: Polar sends several events for one change
 * (e.g. `subscription.updated` + `subscription.active`) with the same
 * `modified_at`; ties are applied in arrival order.
 */
export function isStaleEvent(
  eventAt: string | null | undefined,
  lastAppliedAt: string | null | undefined,
): boolean {
  const event = toMs(eventAt)
  const last = toMs(lastAppliedAt)
  if (event === null || last === null) return false
  return event < last
}
