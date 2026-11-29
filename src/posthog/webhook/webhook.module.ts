import { Module } from '@nestjs/common'
import { ViewsRepository } from '../../views/views.repository'
import { PosthogWebhookService } from './handler'
import { UserTimezoneService } from '../../common/user-timezone.service'

@Module({
  providers: [ViewsRepository, PosthogWebhookService, UserTimezoneService],
  exports: [PosthogWebhookService],
})
export class PosthogWebhookModule {}
