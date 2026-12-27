import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import Stripe from 'stripe'
import { getPrimaryFrontendUrl } from '../common/frontend-url'
import { warnOnce } from '../common/schema-compat'
import { decideSubscriptionAction, isStaleEvent } from './billing-state'
import { BillingRepository } from './billing.repository'

/**
 * Billing service — Databerry charging users for subscriptions.
 *
 * Distinct from `src/stripe/`, which deals with the user's OWN
 * Stripe (where their customers pay them, used as a data source). This
 * service deals with OUR Stripe — the platform account where
 * Databerry receives subscription payments from its users.
 *
 * Two responsibilities:
 *   1. Create a Stripe Checkout Session for a given plan, returning
 *      the hosted-checkout URL the frontend redirects the browser
 *      to. Handles Customer creation / reuse: a user's first
 *      upgrade attempt creates a Stripe Customer and persists the
 *      id on `accounts.stripe_customer_id`; subsequent upgrades
 *      reuse it so the Stripe Dashboard doesn't accumulate
 *      duplicate customers per user.
 *   2. Process subscription lifecycle webhooks (`customer.subscription.created`,
 *      `customer.subscription.updated`, `customer.subscription.deleted`):
 *      map the Stripe customer back to the Databerry account and
 *      update `accounts.plan_id` from the subscription's status and
 *      price. Status → plan rules, "only the current subscription can
 *      downgrade" and out-of-order protection are in `billing-state.ts`.
 *
 * Env vars consumed:
 *   - STRIPE_SECRET_KEY             — platform secret (sk_test_… / sk_live_…)
 *   - STRIPE_BILLING_WEBHOOK_SECRET — webhook signing secret for THIS
 *                                     endpoint
 *   - FRONTEND_URL                  — comma-separated list of allowed
 *                                     frontend origins (CORS). For success/
 *                                     cancel redirects we use only the
 *                                     FIRST entry via `getPrimaryFrontendUrl()`,
 *                                     so the canonical redirect domain is
 *                                     whichever URL you list first.
 */
@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name)
  private stripe: Stripe | null = null

  constructor(private readonly billingRepository: BillingRepository) {}

  /**
   * Lazy Stripe client — initialised on first use rather than at
   * boot so a missing `STRIPE_SECRET_KEY` doesn't crash the whole
   * NestJS process (only the billing endpoints fail). Matches the
   * pattern the other integrations use.
   */
  private getStripe(): Stripe {
    if (this.stripe) return this.stripe
    const key = process.env.STRIPE_SECRET_KEY
    if (!key) {
      this.logger.error('STRIPE_SECRET_KEY is not set — billing is off')
      throw new ServiceUnavailableException('Billing is not available right now. Please try again later.')
    }
    this.stripe = new Stripe(key)
    return this.stripe
  }

  /**
   * Create a Checkout Session for `planId` on behalf of `userId`.
   *
   * Flow:
   *   1. Look up the plan in `subscriptions` to get the
   *      `stripe_price_id` (+ optional `stripe_intro_coupon_id`).
   *      Reject early if either: the plan doesn't exist, the plan
   *      is `free` (nothing to checkout), or the plan hasn't been
   *      wired in Stripe yet (price id null).
   *   2. Ensure the user has a Stripe Customer — create one and
   *      persist the id on `accounts.stripe_customer_id` if this is
   *      the first time. Pass the user's email so receipts go to
   *      the right place; pass `metadata.databerry_user_id` so
   *      webhooks can map the customer back to us without a DB
   *      lookup in the hot path.
   *   3. Create the Checkout Session with `mode: 'subscription'`,
   *      the resolved price, the intro coupon (if any), and our
   *      success / cancel URLs.
   *
   * Returns the hosted-checkout URL — the controller forwards this
   * to the client which `window.location = url` redirects.
   */
  async createCheckoutSession(
    userId: string,
    userEmail: string | undefined,
    planId: string,
  ): Promise<{ url: string }> {
    const { data: plan, error: planError } = await this.billingRepository.findPlanById(planId)

    if (planError || !plan) {
      throw new NotFoundException(`Unknown plan id: ${planId}`)
    }
    if (plan.id === 'free') {
      throw new BadRequestException('Cannot checkout the free plan')
    }
    if (!plan.stripe_price_id) {
      throw new BadRequestException(
        `Plan ${planId} is missing stripe_price_id — populate it in the subscriptions table`,
      )
    }

    // A second Checkout would start a second subscription next to the
    // current one — both billed every month. Switching plans needs the
    // existing subscription changed instead, which isn't self-serve yet.
    const { data: billing, error: billingError } = await this.billingRepository.findBillingState({ userId })
    if (billingError) throw new Error(`billing state lookup failed: ${billingError.message}`)
    if (billing?.stripe_subscription_id && billing.plan_id && billing.plan_id !== 'free') {
      throw new ConflictException({
        statusCode: 409,
        error: 'ALREADY_SUBSCRIBED',
        message:
          'You already have a paid plan. To switch plans, email team@heavenmade.org — a second checkout would bill you twice.',
        currentPlanId: billing.plan_id,
      })
    }

    const customerId = await this.getOrCreateCustomer(userId, userEmail)

    const appUrl = getPrimaryFrontendUrl()
    const successUrl = `${appUrl}/hub?upgraded=${planId}&session_id={CHECKOUT_SESSION_ID}`
    const cancelUrl = `${appUrl}/hub?upgrade_cancelled=1`

    const params: Stripe.Checkout.SessionCreateParams = {
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: plan.stripe_price_id, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: { databerry_user_id: userId, plan_id: planId },
      subscription_data: {
        metadata: { databerry_user_id: userId, plan_id: planId },
      },
    }

    if (plan.stripe_intro_coupon_id) {
      params.discounts = [{ coupon: plan.stripe_intro_coupon_id }]
    } else {
      params.allow_promotion_codes = true
    }

    const session = await this.getStripe().checkout.sessions.create(params)

    if (!session.url) {
      throw new Error('Stripe returned a session without a URL')
    }

    this.logger.log(
      `Checkout session  user=${userId}  plan=${planId}  session=${session.id}`,
    )

    return { url: session.url }
  }

  private async getOrCreateCustomer(
    userId: string,
    userEmail: string | undefined,
  ): Promise<string> {
    const { data: account, error } =
      await this.billingRepository.findStripeCustomerId(userId)

    if (error) {
      throw new Error(`Accounts row missing for user ${userId}: ${error.message}`)
    }

    if (account.stripe_customer_id) {
      try {
        const cached = await this.getStripe().customers.retrieve(
          account.stripe_customer_id,
        )
        if (!cached.deleted) return cached.id
        this.logger.warn(
          `Stripe customer ${account.stripe_customer_id} was deleted — creating a fresh one`,
        )
      } catch (err) {
        const stripeErr = err as { code?: string }
        if (stripeErr.code !== 'resource_missing') throw err
        this.logger.warn(
          `Cached customer ${account.stripe_customer_id} not found in current Stripe mode — creating a fresh one`,
        )
      }
    }

    // Duplicate-safety, two layers:
    //  1. Stripe idempotency key per (account, previously-stored id): a
    //     double-clicked "Upgrade" (two concurrent requests) gets the SAME
    //     customer back from Stripe instead of two. Including the stale id
    //     means a deleted/foreign-mode customer still gets a fresh one.
    //  2. Conditional DB write: only store our id if the row still holds
    //     what we read; if another request won, use its id.
    const previousId = (account.stripe_customer_id as string | null) ?? null
    const customer = await this.getStripe().customers.create(
      {
        email: userEmail,
        metadata: { databerry_user_id: userId },
      },
      { idempotencyKey: `databerry-customer:${userId}:${previousId ?? 'none'}` },
    )

    const { storedId, error: updateError } = await this.billingRepository.claimStripeCustomerId(
      userId,
      customer.id,
      previousId,
    )

    if (updateError) {
      this.logger.warn(
        `Stripe customer ${customer.id} created but DB write failed: ${updateError.message}`,
      )
      return customer.id
    }

    if (storedId && storedId !== customer.id) {
      this.logger.warn(
        `Concurrent customer creation for user ${userId} — using stored ${storedId}, ${customer.id} is unused`,
      )
      return storedId
    }

    return customer.id
  }

  /**
   * Verify the billing webhook signature and parse the event. 400 on a bad
   * signature; 500 when the secret isn't configured, so Stripe retries
   * once it is instead of the event being dropped.
   */
  verifyWebhook(rawBody: Buffer, signature: string): Stripe.Event {
    const webhookSecret = process.env.STRIPE_BILLING_WEBHOOK_SECRET
    if (!webhookSecret) {
      this.logger.error('STRIPE_BILLING_WEBHOOK_SECRET not set — cannot verify billing webhook')
      throw new InternalServerErrorException('Billing webhook is not configured')
    }

    // Outside the try: a missing STRIPE_SECRET_KEY is a 503 (Stripe retries),
    // not an "invalid signature".
    const stripe = this.getStripe()
    try {
      return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret)
    } catch (err) {
      // Body / signature state only — never log any part of the secret.
      this.logger.error(
        `Billing webhook signature verification failed: ${String(err)}  ` +
          `(bodyIsBuffer=${Buffer.isBuffer(rawBody)}  bodySize=${rawBody?.length ?? 'undefined'})`,
      )
      throw new BadRequestException('Invalid Stripe signature')
    }
  }

  /** Apply a verified billing event. Throws on failure (→ 5xx → Stripe retries). */
  async processEvent(event: Stripe.Event): Promise<void> {
    this.logger.log(`Billing webhook  id=${event.id}  type=${event.type}`)

    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription
        await this.applySubscriptionEvent(event.type, event.created, sub)
        return
      }
      default:
        this.logger.debug(`Unhandled billing event type: ${event.type}`)
        return
    }
  }

  /**
   * Apply one subscription lifecycle event to the account. The decision
   * (status → plan, "is this the current subscription", "is this event
   * stale") lives in `billing-state.ts`; this method only does the I/O.
   *
   * Throws on DB failure so the webhook answers 5xx and Stripe retries.
   * Unresolvable events (no matching account, unknown price) are logged
   * and acknowledged — retrying them can't succeed.
   */
  private async applySubscriptionEvent(
    eventType: string,
    eventCreated: number,
    sub: Stripe.Subscription,
  ): Promise<void> {
    const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id
    const userIdFromMetadata = sub.metadata?.databerry_user_id ?? null

    const lookup = await this.billingRepository.findBillingState(
      userIdFromMetadata ? { userId: userIdFromMetadata } : { customerId },
    )
    if (lookup.error) {
      throw new Error(`billing state lookup failed for sub ${sub.id}: ${lookup.error.message}`)
    }
    const account = lookup.data
    if (!account) {
      this.logger.warn(
        `Subscription ${sub.id} (${eventType}) has no matching account (customer=${customerId})`,
      )
      return
    }
    const userId = account.user_id

    if (lookup.hasEventColumn && isStaleEvent(eventCreated, account.stripe_last_event_created)) {
      this.logger.log(
        `Ignoring out-of-order ${eventType}  user=${userId}  sub=${sub.id}  ` +
          `event.created=${eventCreated} < last applied ${account.stripe_last_event_created}`,
      )
      return
    }

    const action = decideSubscriptionAction({
      eventType,
      status: sub.status,
      subscriptionId: sub.id,
      currentSubscriptionId: account.stripe_subscription_id,
    })

    if (action.kind === 'ignore') {
      this.logger.log(`No plan change  user=${userId}  sub=${sub.id}  (${action.reason})`)
      return
    }

    let patch: { plan_id: string; stripe_subscription_id: string | null }
    if (action.kind === 'revert_to_free') {
      patch = { plan_id: 'free', stripe_subscription_id: null }
    } else {
      const priceId = sub.items.data[0]?.price.id
      if (!priceId) {
        this.logger.warn(`Subscription ${sub.id} has no price — skipping`)
        return
      }
      const { data: plan, error: planError } =
        await this.billingRepository.findPlanByStripePriceId(priceId)
      if (planError || !plan) {
        this.logger.warn(`Subscription ${sub.id} uses unknown stripe_price_id=${priceId}`)
        return
      }
      patch = { plan_id: plan.id as string, stripe_subscription_id: sub.id }
    }

    const { applied, error } = await this.billingRepository.applyPlanChange(
      userId,
      patch,
      lookup.hasEventColumn ? eventCreated : null,
    )
    if (error) {
      this.logger.error(`Failed to update plan for user ${userId}: ${error.message}`)
      throw new Error(error.message)
    }
    if (!applied) {
      // The conditional write matched nothing: a newer event for this
      // account was applied between our read and write.
      this.logger.log(`Ignoring ${eventType} for user ${userId} — a newer event already applied`)
      return
    }

    if (!lookup.hasEventColumn) {
      warnOnce(
        this.logger,
        'accounts.stripe_last_event_created',
        'accounts.stripe_last_event_created is missing — billing events are applied without ' +
          'out-of-order protection. Apply scripts/2026-12-billing-event-order.sql.',
      )
    }

    this.logger.log(
      `Applied ${eventType}  user=${userId}  plan=${patch.plan_id}  sub=${sub.id}  status=${sub.status}`,
    )
  }
}
