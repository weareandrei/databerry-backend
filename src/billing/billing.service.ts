import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import { getPrimaryFrontendUrl } from '../common/frontend-url'
import { decideSubscriptionAction, isStaleEvent } from './billing-state'
import { BillingRepository, type PlanPatch } from './billing.repository'
import { isTrialEligible, TRIAL_DAYS } from './data-access'
import { DataAccessService } from './data-access.service'
import {
  createPolarClient,
  polarErrorMessage,
  polarStatus,
  PolarWebhookUnknownTypeError,
  PolarWebhookVerificationError,
  validatePolarEvent,
  type PolarClient,
  type PolarSubscription,
  type PolarWebhookPayload,
} from './polar'
import { toSubscriptionSummary, type SubscriptionSummary } from './subscription-summary'

/** A verified webhook: Polar's delivery id (`webhook-id`) + the payload, or an event type we don't know. */
export type VerifiedWebhook =
  | { kind: 'event'; id: string; payload: PolarWebhookPayload }
  | { kind: 'unknown_type'; id: string; type: string | null }

const SUBSCRIPTION_EVENTS = new Set([
  'subscription.created',
  'subscription.active',
  'subscription.updated',
  'subscription.cycled',
  'subscription.past_due',
  'subscription.canceled',
  'subscription.uncanceled',
  'subscription.paused',
  'subscription.resumed',
  'subscription.revoked',
])

/**
 * Billing service — Foxpanel charging users for subscriptions, through
 * Polar (merchant of record).
 *
 * Distinct from `src/stripe/`, which deals with the user's OWN Stripe
 * (where their customers pay them, used as a data source).
 *
 *   1. Checkout: a Polar checkout for the plan's product, with our user id
 *      as the Polar customer's external id (so no Polar customer id is
 *      stored), the intro discount, and the 7-day trial for an account
 *      that never had one.
 *   2. Webhook: subscription lifecycle events → `accounts.plan_id`,
 *      `polar_subscription_id`, trial dates and `subscription_ended_at`.
 *      Status → plan rules, "only the current subscription can downgrade"
 *      and out-of-order protection are in `billing-state.ts`.
 *   3. Settings → subscription: read / cancel / resume the subscription,
 *      and a customer-portal link (payment method, invoices).
 *
 * Env: POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET, POLAR_SERVER (see
 * `polar.ts`); FRONTEND_URL — redirects use only its FIRST entry
 * (`getPrimaryFrontendUrl()`).
 */
@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name)
  private polar: PolarClient | null = null

  constructor(
    private readonly billingRepository: BillingRepository,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  /**
   * Lazy Polar client — a missing POLAR_ACCESS_TOKEN doesn't stop the
   * server; only the billing endpoints answer 503.
   */
  private getPolar(): PolarClient {
    if (this.polar) return this.polar
    const client = createPolarClient()
    if (!client) {
      this.logger.error('POLAR_ACCESS_TOKEN is not set — billing is off')
      throw new ServiceUnavailableException(
        'Billing is not available right now. Please try again later.',
      )
    }
    this.polar = client
    return client
  }

  // ── Checkout ─────────────────────────────────────────────────

  /**
   * Create a Polar checkout for `planId` on behalf of `userId` and return
   * its URL (the client redirects the browser to it).
   *
   * Both paid plans carry a 7-day trial (card up front, first charge on
   * day 8), once per account: an account that already had a trial or a
   * subscription checks out with `allow_trial: false` and pays at once.
   */
  async createCheckoutSession(
    userId: string,
    userEmail: string | undefined,
    planId: string,
  ): Promise<{ url: string }> {
    const { data: plan, error: planError } = await this.billingRepository.findPlanById(planId)
    if (planError) throw new Error(`plan lookup failed: ${planError.message}`)
    if (!plan) throw new NotFoundException(`Unknown plan id: ${planId}`)
    if (plan.id === 'free') {
      throw new BadRequestException('Cannot checkout the free plan')
    }
    if (!plan.polar_product_id) {
      throw new BadRequestException(
        `Plan ${planId} is not on sale yet — its polar_product_id is missing in the subscriptions table`,
      )
    }

    // A second checkout would start a second subscription next to the
    // current one — both billed every month. Switching plans needs the
    // existing subscription changed instead, which isn't self-serve yet.
    const { data: billing, error: billingError } =
      await this.billingRepository.findBillingState(userId)
    if (billingError) throw new Error(`billing state lookup failed: ${billingError.message}`)
    if (billing?.polar_subscription_id && billing.plan_id && billing.plan_id !== 'free') {
      throw new ConflictException({
        statusCode: 409,
        error: 'ALREADY_SUBSCRIBED',
        message:
          'You already have a paid plan. To switch plans, email team@heavenmade.org — a second checkout would bill you twice.',
        currentPlanId: billing.plan_id,
      })
    }

    // One trial per account, whichever plan: never trialled (card-less or
    // card) and never subscribed.
    const { data: trialState, error: trialError } =
      await this.billingRepository.findTrialState(userId)
    if (trialError) throw new Error(`trial state lookup failed: ${trialError.message}`)
    const withTrial = isTrialEligible(trialState)

    const polar = this.getPolar()

    const appUrl = getPrimaryFrontendUrl()
    const successUrl =
      `${appUrl}/hub?upgraded=${encodeURIComponent(planId)}` +
      (withTrial ? '&trial=1' : '') +
      '&checkout_id={CHECKOUT_ID}'

    const metadata = { foxpanel_user_id: userId, plan_id: planId }
    const checkout = await polar.checkouts
      .create({
        products: [plan.polar_product_id],
        external_customer_id: userId,
        customer_email: userEmail ?? null,
        metadata,
        success_url: successUrl,
        return_url: `${appUrl}/hub?upgrade_cancelled=1`,
        ...(plan.polar_discount_id
          ? { discount_id: plan.polar_discount_id }
          : { allow_discount_codes: true }),
        // The trial length is set here too, so it's 7 days whatever the
        // product says; without a trial the product's own is switched off.
        ...(withTrial
          ? { allow_trial: true, trial_interval: 'day' as const, trial_interval_count: TRIAL_DAYS }
          : { allow_trial: false }),
      })
      .catch((err: unknown) => {
        const status = polarStatus(err)
        if (status !== null && status >= 400 && status < 500 && status !== 401 && status !== 403) {
          this.logger.warn(
            `Polar refused checkout  user=${userId}  plan=${planId}  status=${status}: ${polarErrorMessage(err)}`,
          )
          throw new BadRequestException(polarErrorMessage(err) ?? "Checkout couldn't be started.")
        }
        throw err
      })

    if (!checkout.url) throw new Error('Polar returned a checkout without a URL')

    this.logger.log(
      `Checkout  user=${userId}  plan=${planId}  trial=${withTrial}  checkout=${checkout.id}`,
    )
    return { url: checkout.url }
  }

  // ── Webhook ──────────────────────────────────────────────────

  /**
   * Verify a Polar webhook (Standard Webhooks signature over the raw body).
   * 403 on a bad signature, 400 on a malformed body, 503 when the secret
   * isn't configured (Polar retries once it is). An event type this SDK
   * doesn't know comes back as `unknown_type` (the controller answers 202).
   */
  async verifyWebhook(
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<VerifiedWebhook> {
    const secret = process.env.POLAR_WEBHOOK_SECRET?.trim()
    if (!secret) {
      this.logger.error('POLAR_WEBHOOK_SECRET is not set — cannot verify billing webhook')
      throw new ServiceUnavailableException('Billing webhook is not configured')
    }
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      throw new BadRequestException('Missing request body')
    }

    const flat: Record<string, string> = {}
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') flat[key.toLowerCase()] = value
      else if (Array.isArray(value) && value.length > 0) flat[key.toLowerCase()] = value.join(', ')
    }
    const id = flat['webhook-id'] ?? ''

    try {
      const payload = await validatePolarEvent(rawBody, flat, secret)
      return { kind: 'event', id, payload }
    } catch (err) {
      if (err instanceof PolarWebhookUnknownTypeError) {
        return { kind: 'unknown_type', id, type: err.eventType }
      }
      if (err instanceof PolarWebhookVerificationError) {
        // Body / header state only — never log any part of the secret.
        this.logger.error(
          `Billing webhook signature verification failed: ${err.message}  (bodySize=${rawBody.length})`,
        )
        throw new HttpException('Invalid webhook signature', HttpStatus.FORBIDDEN)
      }
      this.logger.error(
        `Billing webhook body rejected: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw new BadRequestException('Invalid webhook payload')
    }
  }

  /** Apply a verified billing event. Throws on failure (→ 5xx → Polar retries). */
  async processEvent(payload: PolarWebhookPayload, webhookId = ''): Promise<void> {
    this.logger.log(`Billing webhook  id=${webhookId}  type=${payload.type}`)
    if (!SUBSCRIPTION_EVENTS.has(payload.type)) {
      this.logger.debug(`Unhandled billing event type: ${payload.type}`)
      return
    }
    const sub = payload.data as PolarSubscription
    await this.applySubscriptionEvent(payload.type, payload.timestamp, sub)
  }

  /**
   * Apply one subscription lifecycle event to the account. The decision
   * (status → plan, "is this the current subscription", "is this event
   * stale") lives in `billing-state.ts`; this method only does the I/O.
   *
   * Throws on DB failure so the webhook answers 5xx and Polar retries.
   * Unresolvable events (no matching account, unknown product) are logged
   * and acknowledged — retrying them can't succeed.
   */
  private async applySubscriptionEvent(
    eventType: string,
    eventTimestamp: string,
    sub: PolarSubscription,
  ): Promise<void> {
    // Checkouts made before the rename carry the old key.
    const metadataUser = sub.metadata?.foxpanel_user_id ?? sub.metadata?.databerry_user_id
    const userId =
      sub.customer?.external_id ||
      (typeof metadataUser === 'string' && metadataUser ? metadataUser : null)
    if (!userId) {
      this.logger.warn(
        `Subscription ${sub.id} (${eventType}) has no external customer id or foxpanel_user_id`,
      )
      return
    }

    const lookup = await this.billingRepository.findBillingState(userId)
    if (lookup.error) {
      throw new Error(`billing state lookup failed for sub ${sub.id}: ${lookup.error.message}`)
    }
    const account = lookup.data
    if (!account) {
      this.logger.warn(
        `Subscription ${sub.id} (${eventType}) has no matching account (user=${userId})`,
      )
      return
    }

    // The version of the subscription this event carries.
    const eventAt =
      toIso(sub.modified_at) ??
      toIso(sub.created_at) ??
      toIso(eventTimestamp) ??
      new Date().toISOString()
    if (isStaleEvent(eventAt, account.billing_last_event_at)) {
      this.logger.log(
        `Ignoring out-of-order ${eventType}  user=${userId}  sub=${sub.id}  ` +
          `at=${eventAt} < last applied ${account.billing_last_event_at}`,
      )
      return
    }

    const action = decideSubscriptionAction({
      eventType,
      status: sub.status,
      endedAt: sub.ended_at,
      subscriptionId: sub.id,
      currentSubscriptionId: account.polar_subscription_id,
    })

    if (action.kind === 'ignore') {
      this.logger.log(`No plan change  user=${userId}  sub=${sub.id}  (${action.reason})`)
      return
    }

    // The subscription's trial, recorded on the account so the app can show
    // it and the trial is never given twice.
    const trialStart = toIso(sub.trial_start)
    const trialEnd = toIso(sub.trial_end)
    const trial =
      trialStart && trialEnd ? { trial_started_at: trialStart, trial_ends_at: trialEnd } : {}

    let patch: PlanPatch
    if (action.kind === 'revert_to_free') {
      patch = {
        plan_id: 'free',
        polar_subscription_id: null,
        // Why the data paused ("subscription ended") and since when.
        subscription_ended_at: toIso(sub.ended_at) ?? new Date().toISOString(),
        ...trial,
      }
    } else {
      const { data: plan, error: planError } =
        await this.billingRepository.findPlanByPolarProductId(sub.product_id)
      if (planError)
        throw new Error(`plan lookup failed for product ${sub.product_id}: ${planError.message}`)
      if (!plan) {
        this.logger.warn(`Subscription ${sub.id} uses unknown polar_product_id=${sub.product_id}`)
        return
      }
      patch = { plan_id: plan.id, polar_subscription_id: sub.id, ...trial }
    }

    const { applied, error } = await this.billingRepository.applyPlanChange(userId, patch, eventAt)
    if (error) {
      this.logger.error(`Failed to update plan for user ${userId}: ${error.message}`)
      throw new Error(error.message)
    }
    if (!applied) {
      // The conditional write matched nothing: a newer state for this
      // account was applied between our read and write.
      this.logger.log(`Ignoring ${eventType} for user ${userId} — a newer event already applied`)
      return
    }

    // Data access follows the plan at once on this instance (others within a minute).
    this.dataAccess?.invalidate(userId)

    this.logger.log(
      `Applied ${eventType}  user=${userId}  plan=${patch.plan_id}  sub=${sub.id}  status=${sub.status}`,
    )
  }

  // ── Subscription management (settings → subscription) ──────────────

  /** The account's subscription, read live from Polar. `status: 'none'` without one. */
  async getSubscription(userId: string): Promise<SubscriptionSummary> {
    const { planId, planName, subscriptionId } = await this.subscriptionRef(userId)
    if (!subscriptionId) return toSubscriptionSummary(planId, planName, null)
    try {
      const sub = await this.getPolar().subscriptions.get(subscriptionId)
      return toSubscriptionSummary(planId, planName, sub)
    } catch (err) {
      if (polarStatus(err) === 404) {
        this.logger.warn(`Subscription ${subscriptionId} of user ${userId} not found in Polar`)
        return toSubscriptionSummary(planId, planName, null)
      }
      throw err
    }
  }

  /**
   * Cancel at the end of the current period — during a trial that's the
   * trial's end, so the card is never charged. Access stays until then.
   */
  async cancelSubscription(userId: string): Promise<SubscriptionSummary> {
    return this.setCancelAtPeriodEnd(userId, true)
  }

  /** Undo a scheduled cancellation. */
  async resumeSubscription(userId: string): Promise<SubscriptionSummary> {
    return this.setCancelAtPeriodEnd(userId, false)
  }

  private async setCancelAtPeriodEnd(
    userId: string,
    cancel: boolean,
  ): Promise<SubscriptionSummary> {
    const { planId, planName, subscriptionId } = await this.subscriptionRef(userId)
    if (!subscriptionId) throw noSubscription()
    const polar = this.getPolar()
    try {
      const sub = await polar.subscriptions.update(subscriptionId, { cancel_at_period_end: cancel })
      this.logger.log(
        `Subscription ${subscriptionId}  user=${userId}  cancel_at_period_end=${cancel}`,
      )
      return toSubscriptionSummary(planId, planName, sub)
    } catch (err) {
      const status = polarStatus(err)
      if (status === 404) throw noSubscription()
      if (status !== null && status >= 400 && status < 500 && status !== 401) {
        // E.g. the subscription has already ended.
        throw new BadRequestException(
          polarErrorMessage(err) ?? "This subscription can't be changed.",
        )
      }
      throw err
    }
  }

  /**
   * A Polar customer-portal link (payment method, invoices, cancel). Valid
   * for about an hour, so one is made per click. 404 NO_CUSTOMER when the
   * user has never checked out.
   */
  async createPortalSession(userId: string): Promise<{ url: string }> {
    const polar = this.getPolar()
    try {
      const session = await polar.customerSessions.create({
        external_customer_id: userId,
        return_url: `${getPrimaryFrontendUrl()}/hub/settings#subscription`,
      })
      return { url: session.customer_portal_url }
    } catch (err) {
      if (polarStatus(err) === 404) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'NO_CUSTOMER',
          message: "You don't have any billing details yet — start a subscription first.",
        })
      }
      throw err
    }
  }

  private async subscriptionRef(
    userId: string,
  ): Promise<{ planId: string; planName: string | null; subscriptionId: string | null }> {
    const { data, error } = await this.billingRepository.findBillingState(userId)
    if (error) throw new Error(`subscription lookup failed: ${error.message}`)
    const planId = data?.plan_id ?? 'free'
    const subscriptionId = data?.polar_subscription_id ?? null
    const planName = await this.billingRepository.findPlanName(planId)
    return { planId, planName, subscriptionId }
  }
}

function noSubscription(): NotFoundException {
  return new NotFoundException({
    statusCode: 404,
    error: 'NO_SUBSCRIPTION',
    message: "You don't have a subscription to change.",
  })
}

function toIso(v: string | null | undefined): string | null {
  if (!v) return null
  const t = Date.parse(v)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}
