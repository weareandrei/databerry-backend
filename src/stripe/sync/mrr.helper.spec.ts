import { computeMonthlyAmountCents, subItemsTouchProducts, subscriptionItemsForRow } from './mrr.helper'
import type { StripeSubscriptionItemRow, StripeSubscriptionRow } from './types'

function sub(items: StripeSubscriptionItemRow[]): StripeSubscriptionRow {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    currency: 'usd',
    created: 1_700_000_000,
    canceled_at: null,
    current_period_end: null,
    items: { data: items },
  }
}

function item(
  unitAmount: number | null,
  interval: 'day' | 'week' | 'month' | 'year',
  intervalCount = 1,
  quantity: number | null = 1,
  extra: Record<string, unknown> = {},
): StripeSubscriptionItemRow {
  return {
    id: 'si_1',
    quantity,
    price: {
      id: 'price_1',
      product: 'prod_1',
      unit_amount: unitAmount,
      currency: 'usd',
      recurring: { interval, interval_count: intervalCount },
      ...extra,
    },
  }
}

describe('computeMonthlyAmountCents', () => {
  it('counts a monthly price as is', () => {
    expect(computeMonthlyAmountCents(sub([item(2900, 'month')]))).toBe(2900)
  })

  it('spreads a yearly price over 12 months', () => {
    expect(computeMonthlyAmountCents(sub([item(12_000, 'year')]))).toBe(1000)
  })

  it('divides by the interval count (quarterly, every 6 months, every 2 years)', () => {
    expect(computeMonthlyAmountCents(sub([item(30_000, 'month', 3)]))).toBe(10_000)
    expect(computeMonthlyAmountCents(sub([item(60_000, 'month', 6)]))).toBe(10_000)
    expect(computeMonthlyAmountCents(sub([item(240_000, 'year', 2)]))).toBe(10_000)
  })

  it('scales weekly and daily prices up to a month', () => {
    expect(computeMonthlyAmountCents(sub([item(1000, 'week')]))).toBe(4345)
    expect(computeMonthlyAmountCents(sub([item(1000, 'week', 2)]))).toBe(2173)
    expect(computeMonthlyAmountCents(sub([item(100, 'day')]))).toBe(3044)
  })

  it('multiplies by quantity (seats) and sums every item', () => {
    expect(
      computeMonthlyAmountCents(sub([item(1000, 'month', 1, 5), item(12_000, 'year', 1, null)])),
    ).toBe(5000 + 1000)
  })

  it('uses unit_amount_decimal for sub-cent prices', () => {
    expect(
      computeMonthlyAmountCents(
        sub([item(null, 'month', 1, 1000, { unit_amount_decimal: '0.5' })]),
      ),
    ).toBe(500)
  })

  it('counts what it cannot price as 0: tiered prices, one-off prices, no items', () => {
    expect(computeMonthlyAmountCents(sub([item(null, 'month')]))).toBe(0)
    expect(
      computeMonthlyAmountCents(sub([{ id: 'si', quantity: 1, price: { id: 'p', unit_amount: 500 } }])),
    ).toBe(0)
    expect(computeMonthlyAmountCents({ ...sub([]), items: null })).toBe(0)
  })
})

describe('subItemsTouchProducts', () => {
  const items = subscriptionItemsForRow(
    sub([item(1000, 'month'), { ...item(500, 'month'), price: { id: 'p2', product: 'prod_2' } }]),
  )

  it('matches when any item is one of the products', () => {
    expect(subItemsTouchProducts(items, ['prod_2'])).toBe(true)
    expect(subItemsTouchProducts(items, ['prod_9'])).toBe(false)
  })

  it('treats an empty filter as all products', () => {
    expect(subItemsTouchProducts(items, [])).toBe(true)
    expect(subItemsTouchProducts([], [])).toBe(true)
  })
})
