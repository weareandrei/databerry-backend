import { Module } from '@nestjs/common'
import { APP_INTERCEPTOR } from '@nestjs/core'
import { CronLockService } from '../common/cron-lock.service'
import { ProjectOverviewModule } from '../project-overview/project-overview.module'
import { ProjectsModule } from '../projects/projects.module'
import { SupabaseModule } from '../supabase/supabase.module'
import { UserSettingsModule } from '../user-settings/user-settings.module'
import { AiInsightsController } from './ai-insights.controller'
import { AiInsightsGenerator } from './ai-insights.generator'
import { AiInsightsRepository } from './ai-insights.repository'
import { AiInsightsService } from './ai-insights.service'
import { UserActivityInterceptor } from './user-activity.interceptor'

/** The parts that read numbers and ask the AI, without saving: the preview script uses these. */
@Module({
  imports: [SupabaseModule, ProjectOverviewModule, ProjectsModule, UserSettingsModule],
  providers: [AiInsightsGenerator],
  exports: [AiInsightsGenerator],
})
export class AiInsightsGeneratorModule {}

@Module({
  imports: [SupabaseModule, UserSettingsModule, AiInsightsGeneratorModule],
  controllers: [AiInsightsController],
  providers: [
    AiInsightsRepository,
    AiInsightsService,
    CronLockService,
    { provide: APP_INTERCEPTOR, useClass: UserActivityInterceptor },
  ],
})
export class AiInsightsModule {}
