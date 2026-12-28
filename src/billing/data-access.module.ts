import { Global, Module } from '@nestjs/common'
import { DataAccessRepository } from './data-access.repository'
import { DataAccessService } from './data-access.service'

/**
 * The paid-only rule, app-wide: request guards (`@RequiresDataAccess()`),
 * crons, jobs and webhooks all ask `DataAccessService`. Global so every
 * integration module gets it without an import (and one shared cache).
 */
@Global()
@Module({
  providers: [DataAccessRepository, DataAccessService],
  exports: [DataAccessService],
})
export class DataAccessModule {}
