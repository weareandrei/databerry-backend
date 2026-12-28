import { decideSubscriptionAction, isStaleEvent, subscriptionEffect } from './billing-state'

const ENDED = '2026-12-01T00:00:00.000Z'

describe('subscriptionEffect', () => {
  it.each([
    ['active', null, 'grant'],
    ['trialing', null, 'grant'],
    ['past_due', null, 'keep'],
    // Cancelled at period end, still running until then.
    ['canceled', null, 'keep'],
    ['canceled', ENDED, 'revoke'],
    ['trial_ended', null, 'revoke'],
    ['unpaid', null, 'revoke'],
    ['incomplete', null, 'revoke'],
    ['incomplete_expired', null, 'revoke'],
    ['paused', null, 'revoke'],
    ['some_future_status', null, 'keep'],
  ])('%s (ended_at %s) → %s', (status, endedAt, effect) => {
    expect(subscriptionEffect(status, endedAt)).toBe(effect)
  })
})

describe('decideSubscriptionAction', () => {
  const base = { subscriptionId: 'sub_1', currentSubscriptionId: 'sub_1' }

  it('grants on active / trialing even for a new subscription', () => {
    expect(
      decideSubscriptionAction({
        ...base,
        eventType: 'subscription.active',
        status: 'active',
        currentSubscriptionId: null,
      }),
    ).toEqual({ kind: 'set_plan' })
    expect(
      decideSubscriptionAction({
        ...base,
        eventType: 'subscription.created',
        status: 'trialing',
        currentSubscriptionId: 'sub_old',
      }),
    ).toEqual({ kind: 'set_plan' })
  })

  it('keeps the plan while a cancellation waits for the period end', () => {
    expect(
      decideSubscriptionAction({
        ...base,
        eventType: 'subscription.canceled',
        status: 'canceled',
        endedAt: null,
      }).kind,
    ).toBe('ignore')
  })

  it('reverts when the current subscription ends, its trial ends or it stops being paid', () => {
    for (const status of ['unpaid', 'trial_ended', 'paused', 'incomplete_expired']) {
      expect(
        decideSubscriptionAction({ ...base, eventType: 'subscription.updated', status }),
      ).toEqual({
        kind: 'revert_to_free',
      })
    }
    expect(
      decideSubscriptionAction({
        ...base,
        eventType: 'subscription.updated',
        status: 'canceled',
        endedAt: ENDED,
      }),
    ).toEqual({ kind: 'revert_to_free' })
  })

  it('ignores a revoking status on a subscription that is not current', () => {
    expect(
      decideSubscriptionAction({
        eventType: 'subscription.created',
        status: 'incomplete',
        subscriptionId: 'sub_new',
        currentSubscriptionId: 'sub_paying',
      }).kind,
    ).toBe('ignore')
  })

  it('keeps the plan while past_due', () => {
    expect(
      decideSubscriptionAction({ ...base, eventType: 'subscription.past_due', status: 'past_due' })
        .kind,
    ).toBe('ignore')
  })

  it('only reverts on revoke when the revoked subscription is the current one', () => {
    // Whatever the status says: revoked means access ends now.
    expect(
      decideSubscriptionAction({ ...base, eventType: 'subscription.revoked', status: 'active' }),
    ).toEqual({
      kind: 'revert_to_free',
    })
    expect(
      decideSubscriptionAction({
        eventType: 'subscription.revoked',
        status: 'canceled',
        subscriptionId: 'sub_old',
        currentSubscriptionId: 'sub_new',
      }).kind,
    ).toBe('ignore')
    // Manually assigned plan (no subscription id) is never reverted by a webhook.
    expect(
      decideSubscriptionAction({
        eventType: 'subscription.revoked',
        status: 'canceled',
        subscriptionId: 'sub_x',
        currentSubscriptionId: null,
      }).kind,
    ).toBe('ignore')
  })
})

describe('isStaleEvent', () => {
  const t = '2026-12-28T10:00:00.000Z'

  it('is never stale when nothing was applied yet (or a time is unreadable)', () => {
    expect(isStaleEvent(t, null)).toBe(false)
    expect(isStaleEvent(t, undefined)).toBe(false)
    expect(isStaleEvent(t, 'nope')).toBe(false)
    expect(isStaleEvent(null, t)).toBe(false)
  })

  it('is stale when older than the last applied event', () => {
    expect(isStaleEvent('2026-12-28T09:59:59.999Z', t)).toBe(true)
  })

  it('applies ties and newer events, whatever the offset notation', () => {
    expect(isStaleEvent(t, t)).toBe(false)
    expect(isStaleEvent('2026-12-28T10:00:00+00:00', t)).toBe(false)
    expect(isStaleEvent('2026-12-28T10:00:05Z', t)).toBe(false)
  })
})
