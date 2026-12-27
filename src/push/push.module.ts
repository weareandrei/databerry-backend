import { Module } from '@nestjs/common'
import { PushController } from './push.controller'
import { PushRepository } from './push.repository'
import { PushService } from './push.service'

/** Phone notifications (Expo push) — see `PushService`. */
@Module({
  controllers: [PushController],
  providers: [PushRepository, PushService],
  exports: [PushService],
})
export class PushModule {}
