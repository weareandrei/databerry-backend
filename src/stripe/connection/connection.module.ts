import { Module } from '@nestjs/common'
import { ConnectionsModule } from '../../connections/connections.module'
import { StripeConnectionController } from './connection.controller'
import { StripeOAuthService } from './oauth'
import { StripeSyncModule } from '../sync/sync.module'

@Module({
  imports: [ConnectionsModule, StripeSyncModule],
  controllers: [StripeConnectionController],
  providers: [StripeOAuthService],
})
export class StripeConnectionModule {}
