import {
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common'
import { DataAccessService } from '../billing/data-access.service'
import { createHash } from 'crypto'
import { isMissingFunctionError, isMissingTableError, warnOnce } from '../common/schema-compat'
import { todayInTz } from '../common/tz'
import { UserTimezoneService } from '../common/user-timezone.service'
import { ViewsRepository } from '../views/views.repository'
import { PushService } from '../push/push.service'
import { WebhooksRepository } from './webhooks.repository'
import {
  parseWebhookEvent,
  pushBodyFor,
  startOfUtcDay,
  WEBHOOK_DAILY_LIMIT,
  type WebhookEventInput,
} from './webhook-event'

@Injectable()
export class CustomWebhookService {
  private readonly logger = new Logger(CustomWebhookService.name)

  constructor(
    private readonly webhooksRepository: WebhooksRepository,
    private readonly viewsRepository: ViewsRepository,
    private readonly userTimezone: UserTimezoneService,
    private readonly pushService: PushService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  /**
   * One call from the customer's own product. Checks the key, applies the
   * daily limit, saves the event, updates the webhook's counter / gauge
   * views, and sends a phone notification (in the background).
   */
  async handleCustomWebhook(
    webhookId: string,
    apiKey: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string | null; remainingToday: number | null; ignored?: 'DATA_PAUSED' }> {
    const { data: webhookRow, error: webhookError } =
      await this.webhooksRepository.findByWebhookId(webhookId)

    if (webhookError || !webhookRow) {
      this.logger.warn(`  ⚠ No webhook connection found for webhookId: ${webhookId}`)
      throw new UnauthorizedException('Invalid webhook')
    }

    const connectionId = webhookRow.connection_id as string

    const keyHash = createHash('sha256').update(apiKey).digest('hex')
    const { data: keyRow } = await this.webhooksRepository.findValidKey(
      connectionId,
      keyHash,
    )

    if (!keyRow) {
      this.logger.warn(`  ⚠ Invalid or revoked API key for connection: ${connectionId}`)
      throw new UnauthorizedException('Invalid API key')
    }

    // Paid-only: a paused account (or a plan without the API, e.g. Starter)
    // gets a 200 so the sender doesn't retry, but nothing is recorded.
    // Checked after the key, so the answer tells a stranger nothing.
    if (!(await this.isRecording(connectionId))) {
      this.logger.log(`  Webhook ${webhookId} acknowledged, not recorded (data paused / plan)`)
      return { id: null, remainingToday: null, ignored: 'DATA_PAUSED' }
    }

    const input = parseWebhookEvent(body)
    const saved = await this.saveEvent(connectionId, input)

    await this.updateViews(connectionId, body)

    const pushOn = (webhookRow as { push_notifications?: boolean | null }).push_notifications !== false
    if (pushOn && input.notify) {
      void this.notifyOwner(connectionId, input)
    }

    return saved
  }

  private async isRecording(connectionId: string): Promise<boolean> {
    if (!this.dataAccess) return true
    const { data: connection, error } = await this.webhooksRepository.findConnection(connectionId)
    // Can't tell the owner: record as before (fail open).
    if (error || !connection?.user_id) return true
    return this.dataAccess.canUseConnectionType(connection.user_id as string, 'webhook')
  }

  /**
   * Daily limit, then insert. Until scripts/2026-12-webhook-events.sql is
   * applied there is no table: nothing is stored and nothing is limited.
   */
  private async saveEvent(
    connectionId: string,
    input: WebhookEventInput,
  ): Promise<{ id: string | null; remainingToday: number | null }> {
    const { count, error: countError } = await this.webhooksRepository.countEventsSince(
      connectionId,
      startOfUtcDay(),
    )
    if (countError) {
      if (isMissingTableError(countError)) {
        warnOnce(
          this.logger,
          'webhook_events',
          'webhook_events table is missing — webhook calls are not saved or limited. ' +
            'Apply scripts/2026-12-webhook-events.sql.',
        )
        return { id: null, remainingToday: null }
      }
      this.logger.error(`  ✗ Couldn't count today's webhook calls\n  ${countError.message}`)
      throw new InternalServerErrorException("Couldn't save the event. Please try again.")
    }

    const usedToday = count ?? 0
    if (usedToday >= WEBHOOK_DAILY_LIMIT) {
      throw new HttpException(
        `Daily limit of ${WEBHOOK_DAILY_LIMIT.toLocaleString('en-US')} calls reached. Resets at 00:00 UTC.`,
        HttpStatus.TOO_MANY_REQUESTS,
      )
    }

    const { data, error } = await this.webhooksRepository.insertEvent({
      connection_id: connectionId,
      event: input.event,
      title: input.title,
      value: input.value,
      currency: input.currency,
      properties: input.properties,
    })
    if (error || !data) {
      this.logger.error(`  ✗ Failed to save webhook event\n  ${error?.message ?? 'no row returned'}`)
      throw new InternalServerErrorException("Couldn't save the event. Please try again.")
    }
    return { id: data.id as string, remainingToday: WEBHOOK_DAILY_LIMIT - usedToday - 1 }
  }

  /** Push to the owner's phones: "Tameen" — "New customer: Acme · $1,200.00". */
  private async notifyOwner(connectionId: string, input: WebhookEventInput): Promise<void> {
    try {
      const { data: connection } = await this.webhooksRepository.findConnection(connectionId)
      if (!connection?.user_id) return
      let heading = (connection.name as string | null) ?? 'Databerry'
      if (connection.project_id) {
        const { data: project } = await this.webhooksRepository.findProjectName(
          connection.project_id as string,
        )
        if (project?.name) heading = project.name as string
      }
      await this.pushService.sendToUser(connection.user_id as string, {
        title: heading,
        body: pushBodyFor(input),
        data: { type: 'webhook_event', connectionId, projectId: connection.project_id ?? null },
      })
    } catch (err) {
      this.logger.warn(`  ⚠ Webhook push failed (connection=${connectionId}): ${String(err)}`)
    }
  }

  /** The webhook's counter / gauge views (custom widgets fed by this URL). */
  private async updateViews(connectionId: string, body: Record<string, unknown>): Promise<void> {
    const { data: views } = await this.viewsRepository.findByConnectionId(connectionId)

    if (!views || views.length === 0) return

    this.logger.log(
      `\n  ► handleCustomWebhook views\n  connectionId : ${connectionId}\n  views        : ${views.length}`,
    )

    // No request tz on an inbound webhook: bucket into "today" in the view
    // owner's stored timezone (user_settings.timezone, else UTC) so the
    // count lands on the day their dashboard shows. All views of one
    // connection share an owner.
    const ownerId = (views[0] as { user_id?: string | null }).user_id ?? null
    const today = todayInTz(await this.userTimezone.forUser(ownerId))

    for (const view of views as { id: string; type: string; config: Record<string, unknown> }[]) {
      if (view.type === 'webhook_counter' || view.type === 'webhook_append') {
        await this.incrementDailyCounter(view.id, today)
      } else if (view.type === 'webhook_gauge') {
        const field = (view.config?.field as string) ?? 'value'
        const raw = body[field]
        if (raw == null) {
          this.logger.warn(
            `  ⚠ Field "${field}" not found in body — skipping gauge view ${view.id}`,
          )
          continue
        }
        await this.storeGaugeValue(view.id, String(raw), today)
      }
    }
  }

  /**
   * +1 on today's counter. Atomic via the `increment_view_value` RPC
   * (scripts/2026-12-increment-view-value.sql) so concurrent hits can't
   * lose increments; falls back to the old read-modify-write (racy under
   * concurrency) until that script is applied.
   */
  private async incrementDailyCounter(viewId: string, today: string): Promise<void> {
    const { data, error } = await this.viewsRepository.incrementValue(viewId, today, 1)
    if (!error) {
      this.logger.log(`  ✓ daily counter incremented → ${String(data)}`)
      return
    }
    if (!isMissingFunctionError(error)) {
      this.logger.error(`  ✗ Failed to increment daily counter\n  ${error.message}`)
      return
    }
    warnOnce(
      this.logger,
      'increment_view_value',
      'increment_view_value RPC is missing — webhook counters use a racy read-modify-write. ' +
        'Apply scripts/2026-12-increment-view-value.sql.',
    )
    await this.incrementDailyCounterLegacy(viewId, today)
  }

  private async incrementDailyCounterLegacy(viewId: string, today: string): Promise<void> {
    const { error: insertError } = await this.viewsRepository.insertValue({
      view_id: viewId,
      value: '1',
      created_at: today,
      needs_sync: false,
    })

    if (insertError?.code === '23505') {
      const { data: existing } = await this.viewsRepository.findValueByViewAndDate(viewId, today)

      if (existing) {
        const newValue = (parseInt(existing.value as string, 10) || 0) + 1
        await this.viewsRepository.updateValueById(existing.id as string, {
          value: String(newValue),
          updated_at: new Date().toISOString(),
        })
        this.logger.log(`  ✓ daily counter incremented → ${newValue}`)
      }
    } else if (insertError) {
      this.logger.error(`  ✗ Failed to create daily counter\n  ${insertError.message}`)
    } else {
      this.logger.log(`  ✓ daily counter created → 1`)
    }
  }

  private async storeGaugeValue(viewId: string, value: string, today: string): Promise<void> {
    const { error: insertError } = await this.viewsRepository.insertValue({
      view_id: viewId,
      value,
      created_at: today,
      needs_sync: false,
    })

    if (insertError?.code === '23505') {
      await this.viewsRepository.updateGaugeValue(viewId, today, value)
      this.logger.log(`  ✓ gauge updated → ${value}`)
    } else if (insertError) {
      this.logger.error(`  ✗ Failed to store gauge value\n  ${insertError.message}`)
    } else {
      this.logger.log(`  ✓ gauge created → ${value}`)
    }
  }
}
