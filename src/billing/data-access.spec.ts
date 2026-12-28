import { HttpException, HttpStatus } from '@nestjs/common'
import { dataAccessFor, dataPausedPayload, isStarterPlan, isTrialEligible } from './data-access'
import { DataAccessGuard } from './data-access.guard'
import { toSubscriptionSummary } from './subscription-summary'

const NOW = Date.parse('2026-12-28T12:00:00Z')
const DAY = 86_400_000
const at = (offsetDays: number) => new Date(NOW + offsetDays * DAY).toISOString()

describe('dataAccessFor', () => {
  it('is active on any paid (or hand-set) plan, whatever the dates say', () => {
    expect(dataAccessFor({ plan_id: 'starter', trial_ends_at: at(-30) }, NOW)).toEqual({
      active: true,
      pausedReason: null,
      pausedSince: null,
    })
    expect(dataAccessFor({ plan_id: 'pro', stripe_subscription_id: null }, NOW).active).toBe(true)
  })

  it("keeps an old card-less trial running until it ends — the only active 'free'", () => {
    expect(dataAccessFor({ plan_id: 'free', trial_started_at: at(-2), trial_ends_at: at(5) }, NOW).active).toBe(true)
  })

  it('pauses a brand-new account (no row, or no trial / subscription)', () => {
    const paused = { active: false, pausedReason: 'never_subscribed', pausedSince: null }
    expect(dataAccessFor(null, NOW)).toEqual(paused)
    expect(dataAccessFor({ plan_id: null }, NOW)).toEqual(paused)
  })

  it('says the trial ended, and when', () => {
    expect(dataAccessFor({ plan_id: 'free', trial_started_at: at(-10), trial_ends_at: at(-3) }, NOW)).toEqual({
      active: false,
      pausedReason: 'trial_ended',
      pausedSince: at(-3),
    })
  })

  it('says the subscription ended when a paid subscription stopped', () => {
    expect(
      dataAccessFor(
        { plan_id: 'free', trial_started_at: at(-100), trial_ends_at: at(-93), subscription_ended_at: at(-4) },
        NOW,
      ),
    ).toEqual({ active: false, pausedReason: 'subscription_ended', pausedSince: at(-4) })
    expect(dataAccessFor({ plan_id: 'free', subscription_ended_at: at(-1) }, NOW).pausedReason).toBe(
      'subscription_ended',
    )
  })

  it('reads a Stripe trial cancelled before its first charge as "trial ended"', () => {
    // Cancelled mid-trial: paused from the cancellation.
    expect(
      dataAccessFor({ plan_id: 'free', trial_started_at: at(-6), trial_ends_at: at(1), subscription_ended_at: at(-2) }, NOW),
    ).toEqual({ active: false, pausedReason: 'trial_ended', pausedSince: at(-2) })
    // Ran out at the trial's end (webhook a few minutes late).
    expect(
      dataAccessFor(
        { plan_id: 'free', trial_ends_at: at(-3), subscription_ended_at: new Date(NOW - 3 * DAY + 60_000).toISOString() },
        NOW,
      ),
    ).toEqual({ active: false, pausedReason: 'trial_ended', pausedSince: at(-3) })
  })
})

describe('isTrialEligible', () => {
  it('only for accounts that never had a trial or a subscription', () => {
    expect(isTrialEligible(null)).toBe(true)
    expect(isTrialEligible({ plan_id: 'free' })).toBe(true)
    expect(isTrialEligible({ trial_started_at: at(-400) })).toBe(false)
    expect(isTrialEligible({ stripe_subscription_id: 'sub_1' })).toBe(false)
    expect(isTrialEligible({ polar_subscription_id: 'sub_polar_1' })).toBe(false)
    expect(isTrialEligible({ subscription_ended_at: at(-1) })).toBe(false)
  })
})

describe('isStarterPlan', () => {
  it('matches Starter and its event-tier variations only', () => {
    expect(isStarterPlan({ id: 'starter' })).toBe(true)
    expect(isStarterPlan({ id: 'starter_250k', variation_of: 'starter' })).toBe(true)
    expect(isStarterPlan({ id: 'pro' })).toBe(false)
    expect(isStarterPlan({ id: 'pro_250k', variation_of: 'pro' })).toBe(false)
  })
})

describe('DataAccessGuard', () => {
  function context(authUser?: { id: string }) {
    const request = { headers: {}, authUser }
    return {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => request }),
    } as never
  }
  const reflector = { getAllAndOverride: () => false }

  it('lets an active account through', async () => {
    const access = { forUser: jest.fn().mockResolvedValue({ active: true, pausedReason: null, pausedSince: null }) }
    const guard = new DataAccessGuard(access as never, {} as never, reflector as never)
    await expect(guard.canActivate(context({ id: 'u1' }))).resolves.toBe(true)
  })

  it('answers 402 DATA_PAUSED with the reason for a paused account', async () => {
    const paused = { active: false, pausedReason: 'trial_ended', pausedSince: at(-1) } as const
    const access = { forUser: jest.fn().mockResolvedValue(paused) }
    const guard = new DataAccessGuard(access as never, {} as never, reflector as never)
    const err = await guard.canActivate(context({ id: 'u1' })).catch(e => e)
    expect(err).toBeInstanceOf(HttpException)
    expect(err.getStatus()).toBe(HttpStatus.PAYMENT_REQUIRED)
    expect(err.getResponse()).toEqual(dataPausedPayload(paused))
    expect(err.getResponse()).toMatchObject({ statusCode: 402, error: 'DATA_PAUSED', reason: 'trial_ended' })
  })

  it('needs a signed-in request', async () => {
    const guard = new DataAccessGuard({} as never, {} as never, reflector as never)
    await expect(guard.canActivate(context())).rejects.toMatchObject({ status: 401 })
  })
})

describe('toSubscriptionSummary', () => {
  it("is 'none' without a subscription", () => {
    expect(toSubscriptionSummary('free', 'Free', null)).toMatchObject({
      planId: 'free',
      status: 'none',
      trialEndsAt: null,
      cancelAtPeriodEnd: false,
    })
  })

  it('reads a trialing, cancelled-at-period-end Polar subscription', () => {
    const end = '2026-12-29T09:20:00.000Z'
    const sub = {
      status: 'trialing',
      trial_start: '2026-12-22T09:20:00Z',
      trial_end: end,
      current_period_end: end,
      cancel_at_period_end: true,
      ends_at: end,
      ended_at: null,
      amount: 500,
      currency: 'eur',
      recurring_interval: 'month',
      prices: [{ amount_type: 'fixed', price_amount: 900, price_currency: 'eur', is_archived: false }],
    }
    expect(toSubscriptionSummary('starter', 'Starter', sub as never, NOW)).toEqual({
      planId: 'starter',
      planName: 'Starter',
      status: 'trialing',
      trialEndsAt: end,
      currentPeriodEnd: end,
      cancelAtPeriodEnd: true,
      cancelAt: end,
      priceCents: 900,
      currency: 'eur',
      interval: 'month',
      granted: false,
    })
  })

  it('has no trial end once active, and maps incomplete_expired / trial_ended', () => {
    const base = {
      trial_end: at(-30),
      current_period_end: at(10),
      cancel_at_period_end: false,
      ends_at: null,
      ended_at: null,
      prices: [],
    }
    expect(toSubscriptionSummary('pro', 'Pro', { ...base, status: 'active' } as never, NOW).trialEndsAt).toBeNull()
    expect(toSubscriptionSummary('pro', 'Pro', { ...base, status: 'incomplete_expired' } as never, NOW).status).toBe(
      'incomplete',
    )
    expect(toSubscriptionSummary('pro', 'Pro', { ...base, status: 'trial_ended' } as never, NOW).status).toBe('canceled')
  })
})
