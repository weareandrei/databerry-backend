import {
  Controller,
  Logger,
  Post,
  Param,
  Body,
  RawBody,
  Headers,
  HttpCode,
  HttpStatus,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common'
import { SkipThrottle } from '@nestjs/throttler'
import { CustomWebhookService } from './custom-webhook.service'
import { StripeWebhookService } from '../stripe/webhook/handler'
import { PosthogWebhookService } from '../posthog/webhook/handler'
import { StripeEventLedger } from '../common/stripe-event-ledger.service'

// This controller has NO auth guard — PostHog and Stripe call it directly.
// No rate limit either: providers burst and retry, and a 429 loses events.
@SkipThrottle()
@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name)

  constructor(
    private readonly customWebhookService: CustomWebhookService,
    private readonly stripeWebhookService: StripeWebhookService,
    private readonly posthogWebhookService: PosthogWebhookService,
    private readonly stripeEventLedger: StripeEventLedger,
  ) {}

  @Post('posthog/:connectionId/:viewId')
  @HttpCode(HttpStatus.OK)
  handlePosthogWebhook(
    @Param('connectionId') connectionId: string,
    @Param('viewId') viewId: string,
    @Body() payload: Record<string, unknown>,
  ) {
    // Single structured line — keeps log aggregators (Datadog/Logflare/etc.)
    // happy and lets us grep by `PostHog webhook` without wrestling with the
    // ASCII border that the previous `console.log` block emitted.
    this.logger.log(`PostHog webhook  connectionId=${connectionId}  viewId=${viewId}`)
    // The payload is NOT logged: it's an end-user's event (person
    // properties, emails, URLs). Log only the event name.
    this.logger.debug(`PostHog webhook event=${String(payload?.event ?? '(none)')}`)

    // Fire-and-forget — PostHog expects a fast 200 back
    this.posthogWebhookService
      .handlePosthogEvent(connectionId, viewId, payload)
      .catch(err => this.logger.error('handlePosthogEvent failed', err?.message))
    return { ok: true }
  }

  /**
   * Stripe Connect events (charges on users' own Stripe accounts).
   *
   * Synchronous on purpose: verify the signature (400 if bad), skip
   * already-processed event ids, process, and only then answer 200. A
   * processing failure answers 500 so Stripe retries the delivery
   * (it retries with backoff for up to 3 days); the old fire-and-forget
   * version returned 200 first and silently lost any event whose
   * processing failed.
   */
  @Post('stripe')
  @HttpCode(HttpStatus.OK)
  async handleStripeWebhook(@RawBody() rawBody: Buffer, @Headers('stripe-signature') sig: string) {
    if (!sig) throw new BadRequestException('Missing stripe-signature header')

    const event = this.stripeWebhookService.verifyEvent(rawBody, sig)

    if (await this.stripeEventLedger.isProcessed(event.id)) {
      this.logger.log(`Stripe webhook  id=${event.id}  already processed — skipping`)
      return { ok: true, duplicate: true }
    }

    try {
      await this.stripeWebhookService.processEvent(event)
    } catch (err) {
      this.logger.error(
        `handleStripeEvent failed  id=${event.id}  type=${event.type}: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw new InternalServerErrorException('Webhook processing failed')
    }

    await this.stripeEventLedger.markProcessed(event.id, 'connect')
    return { ok: true }
  }

  @Post('custom/:webhookId')
  @HttpCode(HttpStatus.OK)
  async handleCustomWebhook(
    @Param('webhookId') webhookId: string,
    @Headers('x-api-key') apiKey: string,
    @Body() body: Record<string, unknown>,
  ) {
    if (!apiKey) throw new BadRequestException('Missing X-API-Key header')
    await this.customWebhookService.handleCustomWebhook(webhookId, apiKey, body)
    return { ok: true }
  }
}
