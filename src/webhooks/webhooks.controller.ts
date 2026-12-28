import {
  Controller,
  Logger,
  Post,
  Param,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Optional,
} from '@nestjs/common'
import { DataAccessService } from '../billing/data-access.service'
import { SkipThrottle } from '@nestjs/throttler'
import { CustomWebhookService } from './custom-webhook.service'
import { PosthogWebhookService } from '../posthog/webhook/handler'
import { WebhooksRepository } from './webhooks.repository'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// This controller has NO auth guard — PostHog and users' own tools call it directly.
// No rate limit either: providers burst and retry, and a 429 loses events.
@SkipThrottle()
@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name)

  constructor(
    private readonly customWebhookService: CustomWebhookService,
    private readonly posthogWebhookService: PosthogWebhookService,
    private readonly webhooksRepository: WebhooksRepository,
    @Optional() private readonly dataAccess?: DataAccessService,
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
    this.handlePosthogEvent(connectionId, viewId, payload).catch(err =>
      this.logger.error('handlePosthogEvent failed', err?.message),
    )
    // Always 200: the answer mustn't tell a caller which ids exist.
    return { ok: true }
  }

  /**
   * The URL has no secret, so at least both ids must agree: the view has to
   * read from this connection. Otherwise anyone who learns a view id could
   * force re-counts of it through any URL.
   */
  private async handlePosthogEvent(
    connectionId: string,
    viewId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!UUID.test(connectionId) || !UUID.test(viewId)) return
    const { data: view, error } = await this.webhooksRepository.findViewConnectionId(viewId)
    if (error || !view || view.connection_id !== connectionId) {
      this.logger.warn(`PostHog webhook for view ${viewId} doesn't match connection ${connectionId} — ignored`)
      return
    }
    // Paid-only: acknowledged (200 above) but not counted for a paused account.
    if (this.dataAccess && !(await this.dataAccess.isConnectionActive(connectionId))) {
      this.logger.log(`PostHog webhook for connection ${connectionId} not recorded — account data paused`)
      return
    }
    await this.posthogWebhookService.handlePosthogEvent(connectionId, viewId, payload)
  }

  /**
   * Events from the customer's own product. The key goes in `X-API-Key`
   * or `Authorization: Bearer <key>`. Limited to WEBHOOK_DAILY_LIMIT calls
   * per webhook per day (429 past it).
   */
  @Post('custom/:webhookId')
  @HttpCode(HttpStatus.OK)
  async handleCustomWebhook(
    @Param('webhookId') webhookId: string,
    @Headers('x-api-key') apiKeyHeader: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
    const apiKey = apiKeyHeader?.trim() || bearer
    if (!apiKey) {
      throw new BadRequestException('Missing API key: send it in the X-API-Key header.')
    }
    const saved = await this.customWebhookService.handleCustomWebhook(webhookId, apiKey, body)
    return { ok: true, ...saved }
  }
}
