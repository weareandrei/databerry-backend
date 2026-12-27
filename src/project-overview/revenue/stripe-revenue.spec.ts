process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
import type { Logger } from '@nestjs/common'
import type { OverviewDeps } from '../provider-call'
import { fetchStripeRevenueByPeriodForWorkspace, selectStripeAccounts } from './stripe-revenue'
import { fetchSubscriptionTotals } from './subscriptions'

/** A connection: which Stripe account it reads and its product filter. */
interface Conn {
  id: string
  account: string
  products?: string[]
}

interface Charge {
  account: string
  amount: number
  created: string
  currency?: string
  /** Line items as [product, amount]; charges without them are unattributed. */
  lines?: [string, number][]
}

function deps(conns: Conn[], charges: Charge[] = [], accounts: Record<string, Record<string, unknown>> = {}) {
  const page = <T>(rows: T[], range: { from: number; to: number }) => ({
    data: rows.slice(range.from, range.to + 1),
    error: null,
  })
  const byId = new Map(conns.map(c => [c.id, c]))
  const connectionsRepository = {
    findStripeConnectionsForUser: jest.fn(async () => ({
      data: conns.map(c => ({ id: c.id, type: 'stripe_manual' })),
    })),
    findTypeByConnectionId: jest.fn(async (id: string) => ({
      data: byId.has(id) ? { type: 'stripe_manual' } : null,
    })),
    findStripeAccountId: jest.fn(async (id: string) => ({
      data: { stripe_account_id: byId.get(id)?.account ?? null },
    })),
    findTrackedProductIds: jest.fn(async (id: string) => ({
      data: { tracked_product_ids: byId.get(id)?.products ?? [] },
      error: null,
    })),
  }
  const inRange = (c: Charge, acct: string, from: string, to: string) =>
    c.account === acct && c.created >= from && c.created < to
  const stripeRepository = {
    findSucceededChargesInRange: jest.fn(
      async (acct: string, from: string, to: string, range: { from: number; to: number }) =>
        page(
          charges
            .filter(c => inRange(c, acct, from, to))
            .map(c => ({ amount: c.amount, created: c.created, currency: c.currency ?? 'usd', customer_id: null })),
          range,
        ),
    ),
    findSucceededLineItemsInRange: jest.fn(
      async (acct: string, products: string[], from: string, to: string, range: { from: number; to: number }) =>
        page(
          charges
            .map((c, i) => ({ c, i }))
            .filter(({ c }) => inRange(c, acct, from, to))
            .flatMap(({ c, i }) =>
              (c.lines ?? [])
                .filter(([p]) => products.includes(p))
                .map(([, amount]) => ({
                  charge_id: `ch_${i}`,
                  amount,
                  stripe_charges: { created: c.created, currency: c.currency ?? 'usd', customer_id: null },
                })),
            ),
          range,
        ),
    ),
    findAccountDefaultCurrency: jest.fn(async (acct: string) => ({
      data: { default_currency: accounts[acct]?.default_currency ?? null },
      error: null,
    })),
    findBackfillInfo: jest.fn(async () => ({ data: { backfill_status: 'complete' }, error: null })),
    findMissingPermissions: jest.fn(async (acct: string) => ({
      data: { missing_permissions: accounts[acct]?.missing_permissions ?? [] },
      error: null,
    })),
    findSubscriptionsByStatus: jest.fn(async () => ({
      data: [
        {
          id: 'sub_1',
          status: 'active',
          created: '2026-01-01T00:00:00Z',
          canceled_at: null,
          monthly_amount_cents: 1000,
          currency: 'usd',
          items: [{ product_id: 'prod_a' }],
        },
      ],
      error: null,
    })),
    findSubscriptionsCancelledSince: jest.fn(async () => ({ data: [], error: null })),
  }
  const logger = { warn: jest.fn(), log: jest.fn() } as unknown as Logger
  return { connectionsRepository, stripeRepository, logger } as unknown as OverviewDeps
}

describe('selectStripeAccounts', () => {
  const pick = async (conns: Conn[]) =>
    (await selectStripeAccounts(deps(conns), conns)).selected.map(s => [s.accountId, s.productFilter.sort()])

  it('reads an account once when several unfiltered connections share it', async () => {
    expect(await pick([{ id: 'c1', account: 'A' }, { id: 'c2', account: 'A' }])).toEqual([['A', []]])
  })

  it('an unfiltered connection wins over a filtered one on the same account (either order)', async () => {
    expect(
      await pick([{ id: 'c1', account: 'A', products: ['p1'] }, { id: 'c2', account: 'A' }]),
    ).toEqual([['A', []]])
    expect(
      await pick([{ id: 'c1', account: 'A' }, { id: 'c2', account: 'A', products: ['p1'] }]),
    ).toEqual([['A', []]])
  })

  it('merges filtered connections on one account into the union of their products', async () => {
    expect(
      await pick([
        { id: 'c1', account: 'A', products: ['p1', 'p2'] },
        { id: 'c2', account: 'A', products: ['p2', 'p3'] },
        { id: 'c3', account: 'B', products: ['p9'] },
      ]),
    ).toEqual([
      ['A', ['p1', 'p2', 'p3']],
      ['B', ['p9']],
    ])
  })
})

describe('fetchStripeRevenueByPeriodForWorkspace', () => {
  const periods = [
    { from: '2026-03-01', to: '2026-03-31' },
    { from: '2026-04-01', to: '2026-04-30' },
  ]

  it('empty: not connected, zeros', async () => {
    const d = deps([])
    await expect(fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'UTC')).resolves.toEqual({
      totals: [0, 0],
      currency: null,
      connected: false,
    })
  })

  it('a Common key plus a project key for one product count each charge once', async () => {
    const d = deps(
      [
        { id: 'common', account: 'A' },
        { id: 'project', account: 'A', products: ['p1'] },
      ],
      [{ account: 'A', amount: 5000, created: '2026-04-10T10:00:00.000Z', lines: [['p1', 5000]] }],
    )
    const { totals } = await fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'UTC')
    expect(totals).toEqual([0, 50])
  })

  it('zero-decimal currencies are not divided by 100 (¥5,000 stays 5,000)', async () => {
    const d = deps(
      [{ id: 'c1', account: 'A' }],
      [{ account: 'A', amount: 5000, created: '2026-04-10T10:00:00.000Z', currency: 'jpy' }],
      { A: { default_currency: 'jpy' } },
    )
    await expect(fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'UTC')).resolves.toMatchObject({
      totals: [0, 5000],
      currency: 'jpy',
    })
  })

  it("puts a charge in the period of the user's local day", async () => {
    // 2026-03-31 23:30 in New York is already April 1 UTC.
    const d = deps(
      [{ id: 'c1', account: 'A' }],
      [{ account: 'A', amount: 1000, created: '2026-04-01T03:30:00.000Z' }],
    )
    const ny = await fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'America/New_York')
    expect(ny.totals).toEqual([10, 0])
    const utc = await fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'UTC')
    expect(utc.totals).toEqual([0, 10])
  })

  it('never adds accounts in another currency (no FX)', async () => {
    const d = deps(
      [
        { id: 'c1', account: 'A' },
        { id: 'c2', account: 'B' },
      ],
      [
        { account: 'A', amount: 1000, created: '2026-04-10T10:00:00.000Z', currency: 'usd' },
        { account: 'B', amount: 9000, created: '2026-04-10T10:00:00.000Z', currency: 'eur' },
      ],
    )
    await expect(fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'UTC')).resolves.toMatchObject({
      totals: [0, 10],
      currency: 'usd',
    })
  })

  it('pages past 1,000 charges (medium / large accounts)', async () => {
    const charges = Array.from({ length: 2500 }, () => ({
      account: 'A',
      amount: 100,
      created: '2026-04-10T10:00:00.000Z',
    }))
    const d = deps([{ id: 'c1', account: 'A' }], charges)
    const { totals } = await fetchStripeRevenueByPeriodForWorkspace(d, 'u1', periods, 'UTC')
    expect(totals[1]).toBe(2500)
  })
})

describe('fetchSubscriptionTotals', () => {
  const range = { from: '2026-04-01', to: '2026-04-30' }

  it('sums the account once even with a filtered and an unfiltered connection', async () => {
    const conns = [
      { id: 'c1', account: 'A' },
      { id: 'c2', account: 'A', products: ['prod_a'] },
    ]
    const totals = await fetchSubscriptionTotals(deps(conns), conns, range, 'UTC')
    expect(totals).toMatchObject({ mrrCents: 1000, subscribers: 1 })
  })

  it("is unknown (null), not $0, when the key can't read subscriptions", async () => {
    const conns = [{ id: 'c1', account: 'A' }]
    const d = deps(conns, [], { A: { missing_permissions: ['subscriptions'] } })
    await expect(fetchSubscriptionTotals(d, conns, range, 'UTC')).resolves.toBeNull()
  })
})
