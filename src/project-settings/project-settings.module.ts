import { Module } from '@nestjs/common'
import { ProjectSettingsController } from './project-settings.controller'
import { ProjectSettingsService } from './project-settings.service'
import { ProjectSettingsRepository } from './project-settings.repository'
import { ProjectsModule } from '../projects/projects.module'
import { OwnershipService } from '../common/ownership.service'

@Module({
  imports: [ProjectsModule],
  controllers: [ProjectSettingsController],
  providers: [ProjectSettingsRepository, ProjectSettingsService, OwnershipService],
  exports: [ProjectSettingsService],
})
export class ProjectSettingsModule {}
