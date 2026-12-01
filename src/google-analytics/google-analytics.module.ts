import { Module } from '@nestjs/common'
import { GoogleAnalyticsConnectionModule } from './connection/connection.module'
import { GoogleAnalyticsViewsModule } from './views/views.module'
import { SearchConsoleModule } from './search-console/search-console.module'

@Module({
  imports: [GoogleAnalyticsConnectionModule, GoogleAnalyticsViewsModule, SearchConsoleModule],
})
export class GoogleAnalyticsModule {}
