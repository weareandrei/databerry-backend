import { Module } from '@nestjs/common'
import { ConnectionsController } from './connections.controller'
import { ConnectionsService } from './connections.service'
import { ConnectionsRepositoriesModule } from './connections-repositories.module'
import { PosthogModule } from '../posthog/posthog.module'
import { StripeSyncModule } from '../stripe/sync/sync.module'
import { OwnershipService } from '../common/ownership.service'
import { OAuthContextService } from './oauth-context'
import { PlanLimitsService } from './plan-limits'

@Module({
  imports: [PosthogModule, StripeSyncModule, ConnectionsRepositoriesModule],
  controllers: [ConnectionsController],
  providers: [ConnectionsService, OwnershipService, OAuthContextService, PlanLimitsService],
  exports: [ConnectionsService, ConnectionsRepositoriesModule, OAuthContextService, PlanLimitsService],
})
export class ConnectionsModule {}
