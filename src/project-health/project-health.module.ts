import { Module } from '@nestjs/common'
import { ConnectionsRepositoriesModule } from '../connections/connections-repositories.module'
import { GoogleAnalyticsConnectionModule } from '../google-analytics/connection/connection.module'
import { SearchConsoleModule } from '../google-analytics/search-console/search-console.module'
import { PosthogConnectionModule } from '../posthog/connection/connection.module'
import { ProjectsModule } from '../projects/projects.module'
import { SupabaseModule } from '../supabase/supabase.module'
import { ProjectHealthController } from './project-health.controller'
import { ProjectHealthService } from './project-health.service'

@Module({
  imports: [
    SupabaseModule,
    ConnectionsRepositoriesModule,
    ProjectsModule,
    PosthogConnectionModule,
    GoogleAnalyticsConnectionModule,
    SearchConsoleModule,
  ],
  controllers: [ProjectHealthController],
  providers: [ProjectHealthService],
})
export class ProjectHealthModule {}
