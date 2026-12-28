import { createHmac } from 'node:crypto'
import {
  BadRequestException,
  ConflictException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { BillingController } from './billing.controller'
import { BillingService } from './billing.service'
import { toSubscriptionSummary } from './subscription-summary'

const SECRET = 'polar_whs_test_secret'
const MODIFIED = '2026-12-20T10:00:00.000Z'

function repo(overrides: Record<string, jest.Mock> = {}) {
  return {
    findPlanById: jest.fn().mockResolvedValue({
      data: { id: 'pro', name: 'Pro', polar_product_id: 'prod_pro', polar_discount_id: null },
      error: null,
    }),
    findPlanName: jest.fn().mockResolvedValue('Pro'),
    findBillingState: jest.fn().mockResolvedValue({
      data: {
        user_id: 'u1',
        plan_id: 'free',
        polar_subscription_id: null,
        billing_last_event_at: null,
      },
      error: null,
    }),
    findTrialState: jest.fn().mockResolvedValue({
      data: {
        plan_id: 'free',
        trial_started_at: null,
        stripe_subscription_id: null,
        polar_subscription_id: null,
        subscription_ended_at: null,
      },
      error: null,
    }),
    findPlanByPolarProductId: jest.fn().mockResolvedValue({ data: { id: 'pro' }, error: null }),
    applyPlanChange: jest.fn().mockResolvedValue({ applied: true, error: null }),
    ...overrides,
  }
}

/** A Polar API error as the SDK throws it. */
function polarError(statusCode: number, detail = 'nope') {
  return Object.assign(new Error(detail), { statusCode, error: { detail } })
}

function subscription(status: string, extra: Record<string, unknown> = {}) {
  return {
    id: 'sub_1',
    created_at: '2026-12-01T00:00:00.000Z',
    modified_at: MODIFIED,
    status,
    amount: 500,
    currency: 'eur',
    recurring_interval: 'month',
    current_period_start: '2026-12-20T00:00:00.000Z',
    current_period_end: '2027-01-20T00:00:00.000Z',
    trial_start: null,
    trial_end: null,
    cancel_at_period_end: false,
    canceled_at: null,
    ends_at: null,
    ended_at: null,
    product_id: 'prod_pro',
    customer: { id: 'cus_polar_1', external_id: 'u1' },
    metadata: { databerry_user_id: 'u1', plan_id: 'pro' },
    prices: [
      { amount_type: 'fixed', price_amount: 1500, price_currency: 'eur', is_archived: false },
    ],
    ...extra,
  }
}

function event(type: string, sub: Record<string, unknown>) {
  return { type, timestamp: MODIFIED, api_version: '2026-10', data: sub }
}

/** A real Standard Webhooks signed body + headers, as Polar would send them. */
function signed(payload: Record<string, unknown>, id = 'msg_1', secret = SECRET) {
  const body = JSON.stringify(payload)
  const ts = Math.floor(Date.now() / 1000)
  const sig = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${id}.${ts}.${body}`)
    .digest('base64')
  return {
    raw: Buffer.from(body),
    headers: {
      'webhook-id': id,
      'webhook-timestamp': String(ts),
      'webhook-signature': `v1,${sig}`,
    },
  }
}

/** A service whose Polar client is a fake. */
function withFakePolar(r: ReturnType<typeof repo>, dataAccess?: unknown) {
  const svc = new BillingService(r as never, dataAccess as never)
  const polar = {
    checkouts: {
      create: jest.fn().mockResolvedValue({ id: 'co_1', url: 'https://polar.test/checkout/co_1' }),
    },
    subscriptions: {
      get: jest.fn().mockResolvedValue(subscription('active')),
      update: jest
        .fn()
        .mockImplementation((_id: string, body: { cancel_at_period_end: boolean }) =>
          Promise.resolve(
            subscription('active', { cancel_at_period_end: body.cancel_at_period_end }),
          ),
        ),
    },
    customerSessions: {
      create: jest.fn().mockResolvedValue({ customer_portal_url: 'https://polar.test/portal/s_1' }),
    },
  }
  ;(svc as unknown as { polar: unknown }).polar = polar
  return { svc, polar }
}

const STARTER = {
  id: 'starter',
  name: 'Starter',
  polar_product_id: 'prod_starter',
  polar_discount_id: 'disc_starter',
}

const env = { ...process.env }
beforeEach(() => {
  process.env.FRONTEND_URL = 'https://app.test'
})
afterEach(() => {
  process.env = { ...env }
})

describe('BillingService.createCheckoutSession', () => {
  it('refuses a second checkout while a paid subscription is running (it would bill twice)', async () => {
    const r = repo({
      findBillingState: jest.fn().mockResolvedValue({
        data: {
          user_id: 'u1',
          plan_id: 'starter',
          polar_subscription_id: 'sub_9',
          billing_last_event_at: null,
        },
        error: null,
      }),
    })
    const { svc, polar } = withFakePolar(r)
    const err = await svc.createCheckoutSession('u1', 'a@b.co', 'pro').catch(e => e)
    expect(err).toBeInstanceOf(ConflictException)
    expect(err.getResponse()).toMatchObject({
      error: 'ALREADY_SUBSCRIBED',
      currentPlanId: 'starter',
    })
    expect(polar.checkouts.create).not.toHaveBeenCalled()
  })

  it('answers 503 (not a bare 500) when billing has no Polar token', async () => {
    delete process.env.POLAR_ACCESS_TOKEN
    const svc = new BillingService(repo() as never)
    await expect(svc.createCheckoutSession('u1', 'a@b.co', 'pro')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
  })

  it('refuses the free plan, unknown plans and plans without a Polar product', async () => {
    const free = repo({
      findPlanById: jest.fn().mockResolvedValue({ data: { id: 'free' }, error: null }),
    })
    await expect(
      withFakePolar(free).svc.createCheckoutSession('u1', undefined, 'free'),
    ).rejects.toBeInstanceOf(BadRequestException)
    const unknown = repo({ findPlanById: jest.fn().mockResolvedValue({ data: null, error: null }) })
    await expect(
      withFakePolar(unknown).svc.createCheckoutSession('u1', undefined, 'gold'),
    ).rejects.toBeInstanceOf(NotFoundException)
    const unwired = repo({
      findPlanById: jest
        .fn()
        .mockResolvedValue({ data: { ...STARTER, polar_product_id: null }, error: null }),
    })
    const err = await withFakePolar(unwired)
      .svc.createCheckoutSession('u1', undefined, 'starter')
      .catch(e => e)
    expect(err).toBeInstanceOf(BadRequestException)
    expect(err.message).toContain('polar_product_id')
  })

  it('turns a Polar validation refusal into a 400', async () => {
    const { svc, polar } = withFakePolar(repo())
    polar.checkouts.create.mockRejectedValueOnce(polarError(422))
    await expect(svc.createCheckoutSession('u1', 'a@b.co', 'pro')).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })
})

describe('BillingService.createCheckoutSession — trial (both plans, once per account)', () => {
  it.each([
    ['starter', STARTER],
    [
      'pro',
      { id: 'pro', name: 'Pro', polar_product_id: 'prod_pro', polar_discount_id: 'disc_pro' },
    ],
  ])(
    'gives an eligible account a 7-day card trial on %s, with the intro discount',
    async (planId, plan) => {
      const { svc, polar } = withFakePolar(
        repo({ findPlanById: jest.fn().mockResolvedValue({ data: plan, error: null }) }),
      )
      await expect(svc.createCheckoutSession('u1', 'a@b.co', planId)).resolves.toEqual({
        url: 'https://polar.test/checkout/co_1',
      })
      const params = polar.checkouts.create.mock.calls[0][0]
      expect(params).toMatchObject({
        products: [plan.polar_product_id],
        external_customer_id: 'u1',
        customer_email: 'a@b.co',
        metadata: { databerry_user_id: 'u1', plan_id: planId },
        discount_id: plan.polar_discount_id,
        allow_trial: true,
        trial_interval: 'day',
        trial_interval_count: 7,
        return_url: 'https://app.test/hub?upgrade_cancelled=1',
      })
      expect(params.success_url).toBe(
        `https://app.test/hub?upgraded=${planId}&trial=1&checkout_id={CHECKOUT_ID}`,
      )
    },
  )

  it('gives no trial to an account that already had one, or had a subscription', async () => {
    for (const state of [
      { trial_started_at: '2026-01-01T00:00:00Z' },
      { subscription_ended_at: '2026-06-01T00:00:00Z' },
      { stripe_subscription_id: 'sub_stripe_old' },
      { polar_subscription_id: 'sub_polar_old' },
    ]) {
      const { svc, polar } = withFakePolar(
        repo({
          findPlanById: jest.fn().mockResolvedValue({ data: STARTER, error: null }),
          findTrialState: jest
            .fn()
            .mockResolvedValue({ data: { plan_id: 'free', ...state }, error: null }),
        }),
      )
      await svc.createCheckoutSession('u1', 'a@b.co', 'starter')
      const params = polar.checkouts.create.mock.calls[0][0]
      expect(params.allow_trial).toBe(false)
      expect(params.trial_interval).toBeUndefined()
      expect(params.success_url).not.toContain('trial=1')
    }
  })

  it('offers discount codes when the plan has no intro discount', async () => {
    const { svc, polar } = withFakePolar(repo())
    await svc.createCheckoutSession('u1', 'a@b.co', 'pro')
    const params = polar.checkouts.create.mock.calls[0][0]
    expect(params.discount_id).toBeUndefined()
    expect(params.allow_discount_codes).toBe(true)
  })
})

describe('Billing webhook — plan, trial dates and subscription end', () => {
  it('grants the plan, records the trial and refreshes data access', async () => {
    const r = repo()
    const dataAccess = { invalidate: jest.fn() }
    const svc = new BillingService(r as never, dataAccess as never)
    const sub = subscription('trialing', {
      trial_start: '2026-12-20T10:00:00Z',
      trial_end: '2026-12-27T10:00:00Z',
    })
    await svc.processEvent(event('subscription.created', sub) as never)
    expect(r.findPlanByPolarProductId).toHaveBeenCalledWith('prod_pro')
    expect(r.applyPlanChange).toHaveBeenCalledWith(
      'u1',
      {
        plan_id: 'pro',
        polar_subscription_id: 'sub_1',
        trial_started_at: '2026-12-20T10:00:00.000Z',
        trial_ends_at: '2026-12-27T10:00:00.000Z',
      },
      MODIFIED,
    )
    expect(dataAccess.invalidate).toHaveBeenCalledWith('u1')
  })

  it('finds the account from metadata when the customer has no external id', async () => {
    const r = repo()
    const svc = new BillingService(r as never)
    const sub = subscription('active', {
      customer: { id: 'cus_x', external_id: null },
      metadata: { databerry_user_id: 'u7' },
    })
    await svc.processEvent(event('subscription.active', sub) as never)
    expect(r.findBillingState).toHaveBeenCalledWith('u7')
  })

  it('stamps subscription_ended_at when the current subscription is revoked', async () => {
    const r = repo({
      findBillingState: jest.fn().mockResolvedValue({
        data: {
          user_id: 'u1',
          plan_id: 'pro',
          polar_subscription_id: 'sub_1',
          billing_last_event_at: null,
        },
        error: null,
      }),
    })
    const dataAccess = { invalidate: jest.fn() }
    const svc = new BillingService(r as never, dataAccess as never)
    const sub = subscription('canceled', { ended_at: '2026-12-20T09:00:00Z' })
    await svc.processEvent(event('subscription.revoked', sub) as never)
    expect(r.applyPlanChange).toHaveBeenCalledWith(
      'u1',
      {
        plan_id: 'free',
        polar_subscription_id: null,
        subscription_ended_at: '2026-12-20T09:00:00.000Z',
      },
      MODIFIED,
    )
    expect(dataAccess.invalidate).toHaveBeenCalledWith('u1')
  })

  it('keeps the plan when a cancellation is only scheduled for the period end', async () => {
    const r = repo({
      findBillingState: jest.fn().mockResolvedValue({
        data: {
          user_id: 'u1',
          plan_id: 'pro',
          polar_subscription_id: 'sub_1',
          billing_last_event_at: null,
        },
        error: null,
      }),
    })
    const svc = new BillingService(r as never)
    const sub = subscription('canceled', {
      cancel_at_period_end: true,
      ends_at: '2027-01-20T00:00:00Z',
    })
    await svc.processEvent(event('subscription.canceled', sub) as never)
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('ignores an event older than the last applied state', async () => {
    const r = repo({
      findBillingState: jest.fn().mockResolvedValue({
        data: {
          user_id: 'u1',
          plan_id: 'free',
          polar_subscription_id: null,
          billing_last_event_at: '2026-12-21T00:00:00Z',
        },
        error: null,
      }),
    })
    await new BillingService(r as never).processEvent(
      event('subscription.active', subscription('active')) as never,
    )
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('acknowledges a subscription for an unknown product without changing the plan', async () => {
    const r = repo({
      findPlanByPolarProductId: jest.fn().mockResolvedValue({ data: null, error: null }),
    })
    await new BillingService(r as never).processEvent(
      event('subscription.active', subscription('active')) as never,
    )
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('ignores non-subscription events', async () => {
    const r = repo()
    await new BillingService(r as never).processEvent({
      type: 'order.paid',
      timestamp: MODIFIED,
      data: {},
    } as never)
    expect(r.findBillingState).not.toHaveBeenCalled()
  })
})

describe('Billing webhook (signature, duplicates, failures)', () => {
  beforeEach(() => {
    process.env.POLAR_WEBHOOK_SECRET = SECRET
  })

  function controller(r = repo(), processed = false) {
    const ledger = {
      isProcessed: jest.fn().mockResolvedValue(processed),
      markProcessed: jest.fn().mockResolvedValue(undefined),
    }
    const res = { status: jest.fn() }
    return {
      ctrl: new BillingController(new BillingService(r as never), ledger as never),
      ledger,
      r,
      res,
    }
  }

  it('applies a correctly signed event once and records it', async () => {
    const { ctrl, ledger, r, res } = controller()
    const { raw, headers } = signed(event('subscription.active', subscription('active')))
    await expect(ctrl.handleWebhook(raw, headers, res as never)).resolves.toEqual({ ok: true })
    expect(r.applyPlanChange).toHaveBeenCalledWith(
      'u1',
      { plan_id: 'pro', polar_subscription_id: 'sub_1' },
      MODIFIED,
    )
    expect(ledger.isProcessed).toHaveBeenCalledWith('polar:msg_1')
    expect(ledger.markProcessed).toHaveBeenCalledWith('polar:msg_1', 'polar_billing')
  })

  it('rejects a forged or altered body with 403 and changes nothing', async () => {
    const { ctrl, r, res } = controller()
    const { headers } = signed(event('subscription.active', subscription('active')))
    const tampered = Buffer.from(
      JSON.stringify(
        event(
          'subscription.active',
          subscription('active', { metadata: {}, customer: { external_id: 'attacker' } }),
        ),
      ),
    )
    const forged = await ctrl.handleWebhook(tampered, headers, res as never).catch(e => e)
    expect(forged).toBeInstanceOf(HttpException)
    expect(forged.getStatus()).toBe(403)
    const wrongKey = signed(
      event('subscription.active', subscription('active')),
      'msg_1',
      'another_secret',
    )
    const bad = await ctrl.handleWebhook(wrongKey.raw, wrongKey.headers, res as never).catch(e => e)
    expect(bad.getStatus()).toBe(403)
    const unsigned = await ctrl.handleWebhook(tampered, {}, res as never).catch(e => e)
    expect(unsigned.getStatus()).toBe(403)
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('answers 202 to an event type it does not know', async () => {
    const { ctrl, r, res, ledger } = controller()
    const { raw, headers } = signed({ type: 'something.new', timestamp: MODIFIED, data: {} })
    await expect(ctrl.handleWebhook(raw, headers, res as never)).resolves.toEqual({
      ok: true,
      ignored: true,
    })
    expect(res.status).toHaveBeenCalledWith(202)
    expect(r.findBillingState).not.toHaveBeenCalled()
    expect(ledger.markProcessed).not.toHaveBeenCalled()
  })

  it('answers 400 to a signed body that is not JSON', async () => {
    const { ctrl, res } = controller()
    const id = 'msg_x'
    const ts = Math.floor(Date.now() / 1000)
    const body = 'not json'
    const sig = createHmac('sha256', Buffer.from(SECRET, 'utf8'))
      .update(`${id}.${ts}.${body}`)
      .digest('base64')
    const headers = {
      'webhook-id': id,
      'webhook-timestamp': String(ts),
      'webhook-signature': `v1,${sig}`,
    }
    await expect(
      ctrl.handleWebhook(Buffer.from(body), headers, res as never),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it('skips a redelivered webhook id', async () => {
    const { ctrl, r, res } = controller(repo(), true)
    const { raw, headers } = signed(event('subscription.active', subscription('active')))
    await expect(ctrl.handleWebhook(raw, headers, res as never)).resolves.toEqual({
      ok: true,
      duplicate: true,
    })
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('answers 500 on a DB failure and does not mark it processed, so Polar retries', async () => {
    const failing = repo({
      applyPlanChange: jest.fn().mockResolvedValue({ applied: false, error: { message: 'down' } }),
    })
    const { ctrl, ledger, res } = controller(failing)
    const { raw, headers } = signed(event('subscription.active', subscription('active')), 'msg_2')
    await expect(ctrl.handleWebhook(raw, headers, res as never)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    )
    expect(ledger.markProcessed).not.toHaveBeenCalled()
  })

  it('answers 503 (Polar retries) when the webhook secret is not configured', async () => {
    delete process.env.POLAR_WEBHOOK_SECRET
    const { ctrl, res } = controller()
    const { raw, headers } = signed(event('subscription.active', subscription('active')), 'msg_3')
    await expect(ctrl.handleWebhook(raw, headers, res as never)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
  })

  it('handles a burst of 200 distinct deliveries, each applied once', async () => {
    const { ctrl, r, ledger, res } = controller()
    const bodies = Array.from({ length: 200 }, (_, i) =>
      signed(event('subscription.active', subscription('active')), `msg_b${i}`),
    )
    await Promise.all(
      bodies.map(({ raw, headers }) => ctrl.handleWebhook(raw, headers, res as never)),
    )
    expect(r.applyPlanChange).toHaveBeenCalledTimes(200)
    expect(ledger.markProcessed).toHaveBeenCalledTimes(200)
  })
})

describe('Subscription management (settings)', () => {
  const subscribed = () =>
    repo({
      findBillingState: jest.fn().mockResolvedValue({
        data: {
          user_id: 'u1',
          plan_id: 'pro',
          polar_subscription_id: 'sub_1',
          billing_last_event_at: null,
        },
        error: null,
      }),
    })

  it("reads 'none' without a subscription, and the live Polar state with one", async () => {
    const none = withFakePolar(repo())
    await expect(none.svc.getSubscription('u1')).resolves.toMatchObject({
      planId: 'free',
      status: 'none',
    })
    expect(none.polar.subscriptions.get).not.toHaveBeenCalled()

    const { svc } = withFakePolar(subscribed())
    await expect(svc.getSubscription('u1')).resolves.toEqual({
      planId: 'pro',
      planName: 'Pro',
      status: 'active',
      trialEndsAt: null,
      currentPeriodEnd: '2027-01-20T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      cancelAt: null,
      priceCents: 1500,
      currency: 'eur',
      interval: 'month',
      granted: false,
    })
  })

  it("reads a paid plan as granted when Polar no longer has the subscription", async () => {
    const { svc, polar } = withFakePolar(subscribed())
    polar.subscriptions.get.mockRejectedValueOnce(polarError(404))
    // Still on Pro in our database, with nothing in Polar behind it: given, not bought.
    await expect(svc.getSubscription('u1')).resolves.toMatchObject({ status: 'active', granted: true })
  })

  it('cancels at period end and resumes', async () => {
    const { svc, polar } = withFakePolar(subscribed())
    await expect(svc.cancelSubscription('u1')).resolves.toMatchObject({
      cancelAtPeriodEnd: true,
      cancelAt: '2027-01-20T00:00:00.000Z',
    })
    expect(polar.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true })
    await expect(svc.resumeSubscription('u1')).resolves.toMatchObject({
      cancelAtPeriodEnd: false,
      cancelAt: null,
    })
    expect(polar.subscriptions.update).toHaveBeenLastCalledWith('sub_1', {
      cancel_at_period_end: false,
    })
  })

  it('404s without a subscription and 400s when Polar refuses the change', async () => {
    const none = withFakePolar(repo())
    const err = await none.svc.cancelSubscription('u1').catch(e => e)
    expect(err).toBeInstanceOf(NotFoundException)
    expect(err.getResponse()).toMatchObject({ error: 'NO_SUBSCRIPTION' })

    const { svc, polar } = withFakePolar(subscribed())
    polar.subscriptions.update.mockRejectedValueOnce(
      polarError(403, 'Subscription is already canceled'),
    )
    const refused = await svc.cancelSubscription('u1').catch(e => e)
    expect(refused).toBeInstanceOf(BadRequestException)
    expect(refused.message).toBe('Subscription is already canceled')
  })

  it('opens the customer portal, or 404 NO_CUSTOMER before a first checkout', async () => {
    const { svc, polar } = withFakePolar(repo())
    await expect(svc.createPortalSession('u1')).resolves.toEqual({
      url: 'https://polar.test/portal/s_1',
    })
    expect(polar.customerSessions.create).toHaveBeenCalledWith({
      external_customer_id: 'u1',
      return_url: 'https://app.test/hub/settings#subscription',
    })
    polar.customerSessions.create.mockRejectedValueOnce(polarError(404))
    const err = await svc.createPortalSession('u1').catch(e => e)
    expect(err).toBeInstanceOf(NotFoundException)
    expect(err.getResponse()).toMatchObject({ error: 'NO_CUSTOMER' })
  })
})

describe('toSubscriptionSummary', () => {
  const NOW = Date.parse('2026-12-22T00:00:00Z')

  it('shows the trial end while trialing', () => {
    const sub = subscription('trialing', {
      trial_start: '2026-12-20T00:00:00Z',
      trial_end: '2026-12-27T00:00:00Z',
    })
    expect(toSubscriptionSummary('starter', 'Starter', sub as never, NOW)).toMatchObject({
      status: 'trialing',
      trialEndsAt: '2026-12-27T00:00:00.000Z',
    })
  })

  it('reads a cancellation scheduled during the trial as trialing + cancelAtPeriodEnd', () => {
    const sub = subscription('canceled', {
      trial_end: '2026-12-27T00:00:00Z',
      cancel_at_period_end: true,
      ends_at: '2026-12-27T00:00:00Z',
    })
    expect(toSubscriptionSummary('starter', 'Starter', sub as never, NOW)).toMatchObject({
      status: 'trialing',
      trialEndsAt: '2026-12-27T00:00:00.000Z',
      cancelAtPeriodEnd: true,
      cancelAt: '2026-12-27T00:00:00.000Z',
    })
  })

  it.each([
    ['trial_ended', 'canceled'],
    ['incomplete_expired', 'incomplete'],
    ['unpaid', 'unpaid'],
    ['past_due', 'past_due'],
  ])('maps %s to %s', (status, expected) => {
    expect(toSubscriptionSummary('pro', 'Pro', subscription(status) as never, NOW).status).toBe(
      expected,
    )
  })
})
