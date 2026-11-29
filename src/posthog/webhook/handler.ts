import { Injectable, Logger } from '@nestjs/common'
import { ViewsRepository } from '../../views/views.repository'
import { markNeedsSync } from '../../views/views-sync.helper'
import { todayInTz } from '../../common/tz'
import { UserTimezoneService } from '../../common/user-timezone.service'

@Injectable()
export class PosthogWebhookService {
  private readonly logger = new Logger(PosthogWebhookService.name)

  constructor(
    private readonly viewsRepository: ViewsRepository,
    private readonly userTimezone: UserTimezoneService,
  ) {}

  async handlePosthogEvent(
    connectionId: string,
    viewId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const eventName = payload.event as string | undefined

    this.logger.log(
      `\n  ► handlePosthogEvent\n  connectionId : ${connectionId}\n  viewId       : ${viewId}\n  event        : ${eventName ?? '(none)'}`,
    )

    const { data: view, error: viewError } = await this.viewsRepository.findTypeById(viewId)

    if (viewError || !view) {
      this.logger.warn(`  ⚠ View not found — skipping\n  viewId : ${viewId}`)
      return
    }
    // No request tz on a webhook: "today" is the view owner's today
    // (user_settings.timezone, else UTC), matching the day the scheduler
    // re-counts and the dashboard shows.
    const today = todayInTz(await this.userTimezone.forUser(view.user_id as string | null))

    const viewType = (view.type as string) ?? 'daily_counter'
    this.logger.log(`  → view type : ${viewType}`)

    if (viewType === 'daily_counter') {
      await markNeedsSync(viewId, today, this.viewsRepository)
      this.logger.log(`  ✓ marked needs_sync for viewId=${viewId} date=${today}`)
    } else {
      this.logger.warn(`  ⚠ Unknown view type "${viewType}" — skipping`)
    }
  }
}
