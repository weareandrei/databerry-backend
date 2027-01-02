import { Module } from '@nestjs/common'
import { ConnectionsRepositoriesModule } from '../../connections/connections-repositories.module'
import { ProjectsModule } from '../../projects/projects.module'
import { GoogleAnalyticsConnectionModule } from '../connection/connection.module'
import { SearchConsoleController } from './search-console.controller'
import { SearchConsoleService } from './search-console.service'

@Module({
  imports: [ConnectionsRepositoriesModule, ProjectsModule, GoogleAnalyticsConnectionModule],
  controllers: [SearchConsoleController],
  providers: [SearchConsoleService],
  exports: [SearchConsoleService],
})
export class SearchConsoleModule {}
