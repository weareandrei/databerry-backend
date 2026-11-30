import { Injectable, Logger, UnauthorizedException } from '@nestjs/common'
import { createHash } from 'crypto'
import { isMissingFunctionError, warnOnce } from '../common/schema-compat'
import { todayInTz } from '../common/tz'
import { UserTimezoneService } from '../common/user-timezone.service'
import { ViewsRepository } from '../views/views.repository'
import { WebhooksRepository } from './webhooks.repository'

@Injectable()
export class CustomWebhookService {
  private readonly logger = new Logger(CustomWebhookService.name)

  constructor(
    private readonly webhooksRepository: WebhooksRepository,
    private readonly viewsRepository: ViewsRepository,
    private readonly userTimezone: UserTimezoneService,
  ) {}

  async handleCustomWebhook(
    webhookId: string,
    apiKey: string,
    body: Record<string, unknown>,
  ): Promise<void> {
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

    const { data: views } = await this.viewsRepository.findByConnectionId(connectionId)

    if (!views || views.length === 0) {
      this.logger.log(`  → No views found for custom webhook connection: ${connectionId}`)
      return
    }

    this.logger.log(
      `\n  ► handleCustomWebhook\n  webhookId    : ${webhookId}\n  connectionId : ${connectionId}\n  views        : ${views.length}`,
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
