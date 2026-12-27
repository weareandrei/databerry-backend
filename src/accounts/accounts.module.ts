import { Module } from '@nestjs/common'
import { AccountsController } from './accounts.controller'
import { AccountsService } from './accounts.service'
import { AccountsRepository } from './accounts.repository'
import { FirstStepsService } from './first-steps.service'
import { DecisionsRepository } from '../decisions/decisions.repository'
import { ViewsRepository } from '../views/views.repository'

@Module({
  controllers: [AccountsController],
  // The two repositories only need the global SupabaseService, so their
  // modules (and everything those pull in) can stay out.
  providers: [
    AccountsRepository,
    AccountsService,
    FirstStepsService,
    ViewsRepository,
    DecisionsRepository,
  ],
  exports: [AccountsService],
})
export class AccountsModule {}
