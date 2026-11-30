import { Module } from '@nestjs/common'
import { SupabaseModule } from '../supabase/supabase.module'
import { ConnectionsRepository } from './connections.repository'
import { ConnectionHealthService } from './connection-health.service'
import { ConnectionScopeService } from './connection-scope'
import { UserSettingsModule } from '../user-settings/user-settings.module'

// `ConnectionHealthService` lives here (not in ConnectionsModule) so every
// integration module that already imports the repositories can record
// health without a module cycle. One instance app-wide — its cache is
// shared by every caller. `ConnectionScopeService` (which connections count
// for a project) lives here for the same reason.
@Module({
  imports: [SupabaseModule, UserSettingsModule],
  providers: [ConnectionsRepository, ConnectionHealthService, ConnectionScopeService],
  exports: [ConnectionsRepository, ConnectionHealthService, ConnectionScopeService],
})
export class ConnectionsRepositoriesModule {}
