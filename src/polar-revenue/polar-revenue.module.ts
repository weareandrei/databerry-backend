import { Global, Module } from '@nestjs/common'
import { PolarRevenueService } from './polar-revenue.service'

/** Global: the overview, health and connections all read revenue from it. */
@Global()
@Module({
  providers: [PolarRevenueService],
  exports: [PolarRevenueService],
})
export class PolarRevenueModule {}
