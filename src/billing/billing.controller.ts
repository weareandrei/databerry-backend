import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  Post,
  RawBody,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common'
import { SkipThrottle, Throttle } from '@nestjs/throttler'
import type { Response } from 'express'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { BillingService } from './billing.service'
import { StripeEventLedger } from '../common/stripe-event-ledger.service'
import { ValidBody } from '../common/validation/zod.pipe'
import { CheckoutSessionBody } from './billing.schemas'
import type { SubscriptionSummary } from './subscription-summary'

/**
 * Billing HTTP surface (Polar):
 *
 *   POST /billing/checkout-session
 *     Auth-required. Body: `{ planId }`. Returns `{ url }` — the Polar
 *     checkout the frontend redirects the browser to.
 *
 *   GET  /billing/subscription            — the plan's live Polar state
 *   POST /billing/subscription/cancel     — cancel at period (or trial) end
 *   POST /billing/subscription/resume     — undo that
 *     Auth-required; all three return `SubscriptionSummary`.
 *
 *   POST /billing/portal
 *     Auth-required. Returns `{ url }` — a Polar customer-portal session
 *     (payment method, invoices). 404 NO_CUSTOMER before a first checkout.
 *
 *   POST /billing/webhook
 *     NO auth — Polar calls this directly. Verified by the
 *     `POLAR_WEBHOOK_SECRET` signature inside the service, deduped by
 *     `webhook-id` (the shared webhook ledger). Subscription lifecycle
 *     events update `accounts.plan_id` accordingly.
 *
 * The webhook endpoint is under `/billing/` (not `/webhooks/`, which
 * receives events about users' own tools).
 */
@Controller('billing')
export class BillingController {
  private readonly logger = new Logger(BillingController.name)

  constructor(
    private readonly billingService: BillingService,
    private readonly eventLedger: StripeEventLedger,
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

  @Get('subscription')
  @UseGuards(SupabaseAuthGuard)
  getSubscription(@Req() req: any): Promise<SubscriptionSummary> {
    return this.billingService.getSubscription(req.authUser.id)
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('subscription/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SupabaseAuthGuard)
  cancelSubscription(@Req() req: any): Promise<SubscriptionSummary> {
    return this.billingService.cancelSubscription(req.authUser.id)
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('subscription/resume')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SupabaseAuthGuard)
  resumeSubscription(@Req() req: any): Promise<SubscriptionSummary> {
    return this.billingService.resumeSubscription(req.authUser.id)
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('portal')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SupabaseAuthGuard)
  createPortalSession(@Req() req: any): Promise<{ url: string }> {
    return this.billingService.createPortalSession(req.authUser.id)
  }

  /**
   * Synchronous: verify the signature (403 if bad, 400 if malformed),
   * skip already-processed deliveries, apply the event, then answer 200.
   * An event type the SDK doesn't know answers 202. A processing failure
   * answers 500 so Polar retries.
   */
  // Polar bursts and retries; a 429 would lose plan changes.
  @SkipThrottle()
  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  async handleWebhook(
    @RawBody() rawBody: Buffer,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true; duplicate?: true; ignored?: true }> {
    const verified = await this.billingService.verifyWebhook(rawBody, headers)

    if (verified.kind === 'unknown_type') {
      this.logger.log(
        `Billing webhook  id=${verified.id}  unknown type ${verified.type ?? '(none)'} — accepted, ignored`,
      )
      res.status(HttpStatus.ACCEPTED)
      return { ok: true, ignored: true }
    }

    // Namespaced: the ledger table also holds Stripe event ids.
    const ledgerId = `polar:${verified.id}`
    if (verified.id && (await this.eventLedger.isProcessed(ledgerId))) {
      this.logger.log(`Billing webhook  id=${verified.id}  already processed — skipping`)
      return { ok: true, duplicate: true }
    }

    try {
      await this.billingService.processEvent(verified.payload, verified.id)
    } catch (err) {
      this.logger.error(
        `handleBillingWebhook failed  id=${verified.id}  type=${verified.payload.type}: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw new InternalServerErrorException('Webhook processing failed')
    }

    if (verified.id) await this.eventLedger.markProcessed(ledgerId, 'polar_billing')
    return { ok: true }
  }
}
