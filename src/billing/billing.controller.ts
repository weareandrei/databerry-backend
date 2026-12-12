import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  Post,
  RawBody,
  Req,
  UseGuards,
} from '@nestjs/common'
import { SkipThrottle, Throttle } from '@nestjs/throttler'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { BillingService } from './billing.service'
import { StripeEventLedger } from '../common/stripe-event-ledger.service'
import { ValidBody } from '../common/validation/zod.pipe'
import { CheckoutSessionBody } from './billing.schemas'

/**
 * Billing HTTP surface — two endpoints:
 *
 *   POST /billing/checkout-session
 *     Auth-required. Body: `{ planId }`. Returns `{ url }` —
 *     the hosted-checkout URL the frontend redirects the browser
 *     to (`window.location = url`). Wraps `BillingService`'s
 *     customer-get-or-create + Stripe Checkout Session creation.
 *
 *   POST /billing/webhook
 *     NO auth — Stripe calls this directly. Verified by the
 *     `STRIPE_BILLING_WEBHOOK_SECRET` signature inside the
 *     service, deduped by event id (`StripeEventLedger`). Handles subscription lifecycle events (created /
 *     updated / deleted) and updates `accounts.plan_id` accordingly.
 *
 * The webhook endpoint is under `/billing/` (not `/webhooks/`)
 * specifically so the Stripe Dashboard configuration for the
 * billing webhook is unambiguous — `/webhooks/stripe` is already
 * taken by the Connect webhook that listens to `charge.*` events
 * from users' own Stripe accounts.
 */
@Controller('billing')
export class BillingController {
  private readonly logger = new Logger(BillingController.name)

  constructor(
    private readonly billingService: BillingService,
    private readonly stripeEventLedger: StripeEventLedger,
  ) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('checkout-session')
  @UseGuards(SupabaseAuthGuard)
  async createCheckoutSession(
    @Req() req: any,
    @ValidBody(CheckoutSessionBody) body: CheckoutSessionBody,
  ): Promise<{ url: string }> {
    if (!body.planId || typeof body.planId !== 'string') {
      throw new BadRequestException('Missing planId in request body')
    }
    return this.billingService.createCheckoutSession(
      req.authUser.id,
      req.authUser.email,
      body.planId,
    )
  }

  /**
   * Synchronous: verify the signature (400 if bad), skip already-processed
   * event ids, apply the event, then answer 200. A processing failure
   * answers 500 so Stripe retries — previously this returned 200 before
   * processing, so a transient DB error silently lost a plan change.
   */
  // Stripe bursts and retries; a 429 would lose plan changes.
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @RawBody() rawBody: Buffer,
    @Headers('stripe-signature') sig: string,
  ): Promise<{ ok: true; duplicate?: true }> {
    if (!sig) throw new BadRequestException('Missing stripe-signature header')

    const event = this.billingService.verifyWebhook(rawBody, sig)

    if (await this.stripeEventLedger.isProcessed(event.id)) {
      this.logger.log(`Billing webhook  id=${event.id}  already processed — skipping`)
      return { ok: true, duplicate: true }
    }

    try {
      await this.billingService.processEvent(event)
    } catch (err) {
      this.logger.error(
        `handleBillingWebhook failed  id=${event.id}  type=${event.type}: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw new InternalServerErrorException('Webhook processing failed')
    }

    await this.stripeEventLedger.markProcessed(event.id, 'billing')
    return { ok: true }
  }
}
