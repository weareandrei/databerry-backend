import { Module } from '@nestjs/common'
import { BillingController } from './billing.controller'
import { BillingService } from './billing.service'
import { BillingRepository } from './billing.repository'
import { StripeEventLedger } from '../common/stripe-event-ledger.service'

@Module({
  controllers: [BillingController],
  providers: [BillingRepository, BillingService, StripeEventLedger],
  exports: [BillingRepository],
})
export class BillingModule {}
