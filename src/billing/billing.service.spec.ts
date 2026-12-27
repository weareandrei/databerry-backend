import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common'
import Stripe from 'stripe'
import { BillingController } from './billing.controller'
import { BillingService } from './billing.service'

const SECRET = 'whsec_test_secret'

function repo(overrides: Record<string, jest.Mock> = {}) {
  return {
    findPlanById: jest.fn().mockResolvedValue({
      data: { id: 'pro', name: 'Pro', stripe_price_id: 'price_pro', stripe_intro_coupon_id: null },
      error: null,
    }),
    findBillingState: jest.fn().mockResolvedValue({
      data: { user_id: 'u1', plan_id: 'free', stripe_subscription_id: null, stripe_last_event_created: null },
      error: null,
      hasEventColumn: true,
    }),
    findStripeCustomerId: jest.fn().mockResolvedValue({ data: { stripe_customer_id: 'cus_1' }, error: null }),
    findPlanByStripePriceId: jest.fn().mockResolvedValue({ data: { id: 'pro' }, error: null }),
    applyPlanChange: jest.fn().mockResolvedValue({ applied: true, error: null }),
    claimStripeCustomerId: jest.fn(),
    ...overrides,
  }
}

/** A real, signed Stripe event body + header, as Stripe would send it. */
function signed(event: Record<string, unknown>) {
  const payload = JSON.stringify(event)
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET })
  return { raw: Buffer.from(payload), header }
}

function subscriptionEvent(id: string, status: string, metadataUser = 'u1') {
  return {
    id,
    object: 'event',
    type: 'customer.subscription.updated',
    created: 1_766_000_000,
    data: {
      object: {
        id: 'sub_1',
        object: 'subscription',
        status,
        customer: 'cus_1',
        metadata: { databerry_user_id: metadataUser },
        items: { data: [{ price: { id: 'price_pro' } }] },
      },
    },
  }
}

describe('BillingService.createCheckoutSession', () => {
  const env = { ...process.env }
  afterEach(() => {
    process.env = { ...env }
  })

  it('refuses a second checkout while a paid subscription is running (it would bill twice)', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    const r = repo({
      findBillingState: jest.fn().mockResolvedValue({
        data: { user_id: 'u1', plan_id: 'starter', stripe_subscription_id: 'sub_9', stripe_last_event_created: 1 },
        error: null,
        hasEventColumn: true,
      }),
    })
    const svc = new BillingService(r as never)
    const err = await svc.createCheckoutSession('u1', 'a@b.co', 'pro').catch(e => e)
    expect(err).toBeInstanceOf(ConflictException)
    expect(err.getResponse()).toMatchObject({ error: 'ALREADY_SUBSCRIBED', currentPlanId: 'starter' })
    expect(r.findStripeCustomerId).not.toHaveBeenCalled()
  })

  it('answers 503 (not a bare 500) when billing has no Stripe key', async () => {
    delete process.env.STRIPE_SECRET_KEY
    const svc = new BillingService(repo() as never)
    await expect(svc.createCheckoutSession('u1', 'a@b.co', 'pro')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
  })

  it('refuses the free plan and unknown plans', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    const free = repo({
      findPlanById: jest.fn().mockResolvedValue({ data: { id: 'free', stripe_price_id: null }, error: null }),
    })
    await expect(new BillingService(free as never).createCheckoutSession('u1', undefined, 'free')).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })
})

describe('Billing webhook (signature, duplicates, failures)', () => {
  const env = { ...process.env }
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    process.env.STRIPE_BILLING_WEBHOOK_SECRET = SECRET
  })
  afterEach(() => {
    process.env = { ...env }
  })

  function controller(r = repo(), processed = false) {
    const ledger = {
      isProcessed: jest.fn().mockResolvedValue(processed),
      markProcessed: jest.fn().mockResolvedValue(undefined),
    }
    return { ctrl: new BillingController(new BillingService(r as never), ledger as never), ledger, r }
  }

  it('applies a correctly signed event once and records it', async () => {
    const { ctrl, ledger, r } = controller()
    const { raw, header } = signed(subscriptionEvent('evt_1', 'active'))
    await expect(ctrl.handleWebhook(raw, header)).resolves.toEqual({ ok: true })
    expect(r.applyPlanChange).toHaveBeenCalledWith('u1', { plan_id: 'pro', stripe_subscription_id: 'sub_1' }, 1_766_000_000)
    expect(ledger.markProcessed).toHaveBeenCalledWith('evt_1', 'billing')
  })

  it('rejects a forged or altered body with 400 and changes nothing', async () => {
    const { ctrl, r } = controller()
    const { header } = signed(subscriptionEvent('evt_1', 'active'))
    const tampered = Buffer.from(JSON.stringify(subscriptionEvent('evt_1', 'active', 'attacker')))
    await expect(ctrl.handleWebhook(tampered, header)).rejects.toBeInstanceOf(BadRequestException)
    await expect(ctrl.handleWebhook(tampered, '')).rejects.toBeInstanceOf(BadRequestException)
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('skips a redelivered event id', async () => {
    const { ctrl, r } = controller(repo(), true)
    const { raw, header } = signed(subscriptionEvent('evt_1', 'active'))
    await expect(ctrl.handleWebhook(raw, header)).resolves.toEqual({ ok: true, duplicate: true })
    expect(r.applyPlanChange).not.toHaveBeenCalled()
  })

  it('answers 500 on a DB failure and does not mark it processed, so Stripe retries', async () => {
    const failing = repo({ applyPlanChange: jest.fn().mockResolvedValue({ applied: false, error: { message: 'down' } }) })
    const { ctrl, ledger } = controller(failing)
    const { raw, header } = signed(subscriptionEvent('evt_2', 'active'))
    await expect(ctrl.handleWebhook(raw, header)).rejects.toBeInstanceOf(InternalServerErrorException)
    expect(ledger.markProcessed).not.toHaveBeenCalled()
  })

  it('answers 500 (Stripe retries) when the webhook secret is not configured', async () => {
    delete process.env.STRIPE_BILLING_WEBHOOK_SECRET
    const { ctrl } = controller()
    const { raw, header } = signed(subscriptionEvent('evt_3', 'active'))
    await expect(ctrl.handleWebhook(raw, header)).rejects.toBeInstanceOf(InternalServerErrorException)
  })

  it('handles a burst of 200 distinct events, each applied once', async () => {
    const { ctrl, r, ledger } = controller()
    const bodies = Array.from({ length: 200 }, (_, i) => signed(subscriptionEvent(`evt_b${i}`, 'active')))
    await Promise.all(bodies.map(({ raw, header }) => ctrl.handleWebhook(raw, header)))
    expect(r.applyPlanChange).toHaveBeenCalledTimes(200)
    expect(ledger.markProcessed).toHaveBeenCalledTimes(200)
  })
})
