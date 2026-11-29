import { decideSubscriptionAction, isStaleEvent, subscriptionEffect } from './billing-state'

describe('subscriptionEffect', () => {
  it.each([
    ['active', 'grant'],
    ['trialing', 'grant'],
    ['past_due', 'keep'],
    ['unpaid', 'revoke'],
    ['incomplete', 'revoke'],
    ['incomplete_expired', 'revoke'],
    ['canceled', 'revoke'],
    ['paused', 'revoke'],
    ['some_future_status', 'keep'],
  ])('%s → %s', (status, effect) => {
    expect(subscriptionEffect(status)).toBe(effect)
  })
})

describe('decideSubscriptionAction', () => {
  const base = { subscriptionId: 'sub_1', currentSubscriptionId: 'sub_1' }

  it('grants on active / trialing even for a new subscription', () => {
    expect(
      decideSubscriptionAction({ ...base, eventType: 'customer.subscription.updated', status: 'active', currentSubscriptionId: null }),
    ).toEqual({ kind: 'set_plan' })
    expect(
      decideSubscriptionAction({ ...base, eventType: 'customer.subscription.created', status: 'trialing', currentSubscriptionId: 'sub_old' }),
    ).toEqual({ kind: 'set_plan' })
  })

  it('reverts when the current subscription becomes unpaid / canceled / paused', () => {
    for (const status of ['unpaid', 'canceled', 'paused', 'incomplete_expired']) {
      expect(
        decideSubscriptionAction({ ...base, eventType: 'customer.subscription.updated', status }),
      ).toEqual({ kind: 'revert_to_free' })
    }
  })

  it('ignores a revoking status on a subscription that is not current', () => {
    expect(
      decideSubscriptionAction({
        eventType: 'customer.subscription.created',
        status: 'incomplete',
        subscriptionId: 'sub_new',
        currentSubscriptionId: 'sub_paying',
      }).kind,
    ).toBe('ignore')
  })

  it('keeps the plan while past_due', () => {
    expect(
      decideSubscriptionAction({ ...base, eventType: 'customer.subscription.updated', status: 'past_due' }).kind,
    ).toBe('ignore')
  })

  it('only reverts on delete when the deleted subscription is the current one', () => {
    expect(
      decideSubscriptionAction({ ...base, eventType: 'customer.subscription.deleted', status: 'canceled' }),
    ).toEqual({ kind: 'revert_to_free' })
    expect(
      decideSubscriptionAction({
        eventType: 'customer.subscription.deleted',
        status: 'canceled',
        subscriptionId: 'sub_old',
        currentSubscriptionId: 'sub_new',
      }).kind,
    ).toBe('ignore')
    // Manually assigned plan (no subscription id) is never reverted by a webhook.
    expect(
      decideSubscriptionAction({
        eventType: 'customer.subscription.deleted',
        status: 'canceled',
        subscriptionId: 'sub_x',
        currentSubscriptionId: null,
      }).kind,
    ).toBe('ignore')
  })
})

describe('isStaleEvent', () => {
  const t = 1_796_040_000

  it('is never stale when nothing was applied yet', () => {
    expect(isStaleEvent(t, null)).toBe(false)
    expect(isStaleEvent(t, undefined)).toBe(false)
    expect(isStaleEvent(t, Number.NaN)).toBe(false)
  })

  it('is stale when older than the last applied event', () => {
    expect(isStaleEvent(t - 1, t)).toBe(true)
  })

  it('applies ties and newer events', () => {
    expect(isStaleEvent(t, t)).toBe(false)
    expect(isStaleEvent(t + 5, t)).toBe(false)
  })
})
