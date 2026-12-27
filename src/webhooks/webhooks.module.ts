import { Module } from '@nestjs/common'
import { WebhooksController } from './webhooks.controller'
import { CustomWebhookService } from './custom-webhook.service'
import { WebhooksRepository } from './webhooks.repository'
import { ViewsRepository } from '../views/views.repository'
import { PosthogWebhookModule } from '../posthog/webhook/webhook.module'
import { UserTimezoneService } from '../common/user-timezone.service'
import { PushModule } from '../push/push.module'

@Module({
  imports: [PosthogWebhookModule, PushModule],
  controllers: [WebhooksController],
  providers: [WebhooksRepository, ViewsRepository, CustomWebhookService, UserTimezoneService],
})
export class WebhooksModule {}
