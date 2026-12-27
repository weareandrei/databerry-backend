process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
import { Logger } from '@nestjs/common'
import { StripeViewsService } from './views.service'

function build(account: { backfill_status: string; missing_permissions: string[] }) {
  const connectionsRepository = {
    findIdByConnectionAndUser: jest.fn(async () => ({ data: { id: 'c1' } })),
    findTypeByConnectionId: jest.fn(async () => ({ data: { type: 'stripe_manual' } })),
    findStripeAccountId: jest.fn(async () => ({ data: { stripe_account_id: 'acct_1' } })),
    findTrackedProductIds: jest.fn(async () => ({ data: { tracked_product_ids: [] }, error: null })),
  }
  const empty = { data: [], error: null }
  const stripeRepository = {
    findSucceededChargesInRange: jest.fn(async () => empty),
    findActiveSubscriptions: jest.fn(async () => empty),
    findAccountDefaultCurrency: jest.fn(async () => ({ data: { default_currency: 'usd' }, error: null })),
    findBackfillInfo: jest.fn(async () => ({ data: { backfill_status: account.backfill_status }, error: null })),
    findMissingPermissions: jest.fn(async () => ({
      data: { missing_permissions: account.missing_permissions },
      error: null,
    })),
  }
  const viewsService = { upsertValue: jest.fn(async () => undefined) }
  return new StripeViewsService(
    connectionsRepository as never,
    stripeRepository as never,
    viewsService as never,
  )
}

describe('StripeViewsService.fetchLiveValue — why a value is missing or partial', () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })

  it('a plain value when the account is fully imported and readable', async () => {
    const service = build({ backfill_status: 'complete', missing_permissions: [] })
    await expect(
      service.fetchLiveValue('c1', 'stripe_gross', 'u1', '2026-04-01', '2026-04-30'),
    ).resolves.toEqual({ value: '0', currency: 'usd' })
  })

  it("MRR without Subscriptions read: null with the reason, not '0'", async () => {
    const service = build({ backfill_status: 'complete', missing_permissions: ['subscriptions'] })
    await expect(service.fetchLiveValue('c1', 'stripe_mrr', 'u1')).resolves.toMatchObject({
      value: null,
      unavailable: true,
      reason: 'missing_permissions',
      missingPermissions: ['subscriptions'],
    })
    // Revenue doesn't need subscriptions.
    await expect(
      service.fetchLiveValue('c1', 'stripe_gross', 'u1', '2026-04-01', '2026-04-30'),
    ).resolves.toEqual({ value: '0', currency: 'usd' })
  })

  it('flags values read while the first import is still running', async () => {
    const service = build({ backfill_status: 'in_progress', missing_permissions: [] })
    await expect(
      service.fetchLiveValue('c1', 'stripe_gross', 'u1', '2026-04-01', '2026-04-30'),
    ).resolves.toMatchObject({ value: '0', importing: true })
  })
})
