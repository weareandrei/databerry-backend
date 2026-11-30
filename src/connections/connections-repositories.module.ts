import { Module } from '@nestjs/common'
import { SupabaseModule } from '../supabase/supabase.module'
import { ConnectionsRepository } from './connections.repository'
import { ConnectionHealthService } from './connection-health.service'

// `ConnectionHealthService` lives here (not in ConnectionsModule) so every
// integration module that already imports the repositories can record
// health without a module cycle. One instance app-wide — its cache is
// shared by every caller.
@Module({
  imports: [SupabaseModule],
  providers: [ConnectionsRepository, ConnectionHealthService],
  exports: [ConnectionsRepository, ConnectionHealthService],
})
export class ConnectionsRepositoriesModule {}
