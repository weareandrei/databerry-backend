import { Module } from '@nestjs/common'
import { StripeViewsModule } from './views/views.module'
import { StripeSyncModule } from './sync/sync.module'
import { StripeProductsModule } from './products/products.module'
import { StripeRepositoriesModule } from './stripe-repositories.module'

@Module({
  imports: [
    StripeRepositoriesModule,
    StripeViewsModule,
    StripeSyncModule,
    StripeProductsModule,
  ],
  exports: [
    StripeRepositoriesModule,
    StripeViewsModule,
    StripeSyncModule,
    StripeProductsModule,
  ],
})
export class StripeModule {}
