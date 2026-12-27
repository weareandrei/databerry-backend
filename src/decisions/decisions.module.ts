import { Module } from '@nestjs/common'
import { OwnershipService } from '../common/ownership.service'
import { ProjectOverviewModule } from '../project-overview/project-overview.module'
import { ProjectSettingsModule } from '../project-settings/project-settings.module'
import { DecisionsController } from './decisions.controller'
import { DecisionsRepository } from './decisions.repository'
import { DecisionsService } from './decisions.service'

/** Decisions on the overview graph (see `DecisionsService`). */
@Module({
  imports: [ProjectOverviewModule, ProjectSettingsModule],
  controllers: [DecisionsController],
  providers: [DecisionsRepository, DecisionsService, OwnershipService],
  exports: [DecisionsService],
})
export class DecisionsModule {}
