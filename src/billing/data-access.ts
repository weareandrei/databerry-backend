/**
 * Whether Databerry pulls NEW data for an account — the paid-only rule.
 *
 * Pure (no I/O) so it can be unit-tested (`data-access.spec.ts`);
 * `DataAccessService` loads the account row and caches the answer.
 *
 * An account without a paid subscription or a running trial keeps the
 * dashboard and everything already stored, but nothing new is fetched
 * from its tools (Stripe, PostHog, Google, Calendly, Sentry, MCP…) and
 * its incoming webhooks are acknowledged without being recorded.
 *
 *   active   plan_id is not 'free' — the billing webhook keeps the plan
 *            while the subscription is active / trialing / past_due, and
 *            hand-set plans (no subscription) count too —
 *            OR plan 'free' with `trial_ends_at` in the future (an old
 *            card-less trial still running; the only active 'free') —
 *            unless a subscription ended during it (a card trial
 *            cancelled with immediate effect).
 *
 *   paused, with a reason:
 *     subscription_ended  they had a paid subscription that ended
 *                         (`subscription_ended_at`, written by the
 *                         webhook). pausedSince = that time. A card
 *                         trial cancelled before it was ever charged
 *                         (ended no later than a day after
 *                         `trial_ends_at`) reads as trial_ended instead.
 *     trial_ended         a trial that has run out, never paid after it.
 *                         pausedSince = trial_ends_at (or when the
 *                         trial's subscription ended, if earlier).
 *     never_subscribed    no trial, no subscription — a new account.
 */

export type PausedReason = 'never_subscribed' | 'trial_ended' | 'subscription_ended'

export interface DataAccess {
  active: boolean
  pausedReason: PausedReason | null
  /** ISO timestamp the data stopped, when known. */
  pausedSince: string | null
}

/** The `accounts` columns the rule reads (snake_case, as stored). */
export interface DataAccessAccount {
  plan_id?: string | null
  trial_started_at?: string | null
  trial_ends_at?: string | null
  /** Old Stripe billing subscription (history only). */
  stripe_subscription_id?: string | null
  /** Current Polar subscription. null when none OR the 2026-12 script isn't applied. */
  polar_subscription_id?: string | null
  /** null when unset OR when scripts/2026-12-paid-only.sql isn't applied. */
  subscription_ended_at?: string | null
}

export const ACTIVE: DataAccess = { active: true, pausedReason: null, pausedSince: null }

/** A cancelled card trial ends at (or near) `trial_ends_at`: allow for webhook lag. */
const TRIAL_END_SLACK_MS = 24 * 60 * 60 * 1000

function time(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

function iso(t: number): string {
  return new Date(t).toISOString()
}

export function dataAccessFor(
  account: DataAccessAccount | null | undefined,
  now: number = Date.now(),
): DataAccess {
  const plan = account?.plan_id ?? 'free'
  if (plan !== 'free') return ACTIVE

  const trialEnds = time(account?.trial_ends_at)
  const trialStarted = time(account?.trial_started_at)
  const subEnded = time(account?.subscription_ended_at)
  // A trial whose subscription has since ended (a card trial cancelled
  // straight away) doesn't keep the data on until its planned end.
  const trialCancelled = subEnded !== null && (trialStarted === null || subEnded >= trialStarted)
  if (trialEnds !== null && trialEnds > now && !trialCancelled) return ACTIVE

  if (subEnded !== null) {
    // Ended during (or right at the end of) its trial: never charged.
    if (trialEnds !== null && subEnded <= trialEnds + TRIAL_END_SLACK_MS) {
      return { active: false, pausedReason: 'trial_ended', pausedSince: iso(Math.min(subEnded, trialEnds)) }
    }
    return { active: false, pausedReason: 'subscription_ended', pausedSince: iso(subEnded) }
  }

  if (trialEnds !== null) {
    return { active: false, pausedReason: 'trial_ended', pausedSince: iso(trialEnds) }
  }

  return { active: false, pausedReason: 'never_subscribed', pausedSince: null }
}

/**
 * Whether checkout may give this account the 7-day trial (any paid plan):
 * it never had a trial (card-less, Stripe or Polar) and never had a
 * subscription.
 */
export function isTrialEligible(account: DataAccessAccount | null | undefined): boolean {
  if (!account) return true
  // Someone already on a paid plan (bought or given) has nothing to trial.
  if (account.plan_id && account.plan_id !== 'free') return false
  return (
    !account.trial_started_at &&
    !account.stripe_subscription_id &&
    !account.polar_subscription_id &&
    !account.subscription_ended_at
  )
}

/** One plain sentence for the 402 body, per reason. */
export function dataPausedMessage(reason: PausedReason | null): string {
  switch (reason) {
    case 'trial_ended':
      return 'Your free trial has ended, so Databerry has stopped fetching new data. Subscribe to turn it back on.'
    case 'subscription_ended':
      return 'Your subscription has ended, so Databerry has stopped fetching new data. Subscribe again to turn it back on.'
    default:
      return 'Databerry fetches new data only on a paid plan or a free trial. Start your trial to turn it on.'
  }
}

/** The 402 body for paused accounts — the app branches on `error`. */
export interface DataPausedPayload {
  statusCode: 402
  error: 'DATA_PAUSED'
  reason: PausedReason | null
  message: string
}

export function dataPausedPayload(access: DataAccess): DataPausedPayload {
  return {
    statusCode: 402,
    error: 'DATA_PAUSED',
    reason: access.pausedReason,
    message: dataPausedMessage(access.pausedReason),
  }
}

/** Starter or one of its event-tier variations (`variation_of = 'starter'`). */
export function isStarterPlan(plan: { id: string; variation_of?: string | null }): boolean {
  return plan.id === 'starter' || plan.variation_of === 'starter'
}

/** Length of the card trial both paid plans start with (once per account). */
export const TRIAL_DAYS = 7
