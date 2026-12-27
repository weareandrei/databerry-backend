process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import type { Period } from '../common/periods'
import type { OverviewProviderStatus, TrafficProvider } from './overview-types'

jest.mock('./traffic/visitors-by-period', () => ({ fetchVisitorsByPeriod: jest.fn() }))
jest.mock('./traffic/traffic-metrics', () => ({ fetchVisitorsTotal: jest.fn() }))
jest.mock('./revenue/stripe-revenue', () => ({
  fetchStripeRevenueByPeriodForWorkspace: jest.fn(),
  fetchStripeRevenueForWorkspace: jest.fn(),
}))
jest.mock('./revenue/project-charges', () => ({ fetchProjectCharges: jest.fn() }))
jest.mock('./revenue/subscriptions', () => ({ fetchSubscriptionTotals: jest.fn() }))

/* eslint-disable @typescript-eslint/no-require-imports */
const { fetchWorkspaceTotalsWithPrevious } =
  require('./workspace-totals') as typeof import('./workspace-totals')
const { fetchVisitorsByPeriod } =
  require('./traffic/visitors-by-period') as jest.Mocked<typeof import('./traffic/visitors-by-period')>
const { fetchStripeRevenueByPeriodForWorkspace } =
  require('./revenue/stripe-revenue') as jest.Mocked<typeof import('./revenue/stripe-revenue')>
const { fetchProjectCharges } =
  require('./revenue/project-charges') as jest.Mocked<typeof import('./revenue/project-charges')>
const { fetchSubscriptionTotals } =
  require('./revenue/subscriptions') as jest.Mocked<typeof import('./revenue/subscriptions')>
/* eslint-enable @typescript-eslint/no-require-imports */

type Visitors = Record<string, number[] | null | 'hang' | { fail: OverviewProviderStatus }>

/** Projects p1…pn, each with the traffic connection given (or none). */
function setup(opts: {
  traffic: (TrafficProvider | null)[]
  visitors?: Visitors
  stripe?: boolean
  projectsFail?: boolean
}) {
  const projects = opts.traffic.map((_, i) => ({ id: `p${i + 1}` }))
  const deps = {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    scope: { preferredTrafficConnection: jest.fn(async () => null) },
    connectionsRepository: {
      findStripeConnectionsForUser: jest.fn(async () => ({ data: opts.stripe ? [{ id: 's1' }] : [] })),
    },
  } as never
  const projectsRepository = {
    findByUserId: jest.fn(async () =>
      opts.projectsFail ? { data: null, error: { message: 'db down' } } : { data: projects, error: null },
    ),
  } as never
  const pick = jest.fn(async (_u: string, projectId: string) => opts.traffic[Number(projectId.slice(1)) - 1])

  fetchVisitorsByPeriod.mockImplementation(async (_d, provider, periods, _tz, ctx) => {
    const v = opts.visitors?.[provider.connectionId]
    if (v === 'hang') return new Promise(() => {})
    if (v && 'fail' in v) {
      if (ctx) ctx.trafficStatus = v.fail
      return null
    }
    if (ctx) ctx.trafficStatus = 'ok'
    return v ? v.slice(0, periods.length) : periods.map(() => 0)
  })
  fetchStripeRevenueByPeriodForWorkspace.mockImplementation(async (_d, _u, periods: Period[]) => ({
    totals: periods.map((_, i) => (opts.stripe ? (i + 1) * 100 : 0)),
    currency: opts.stripe ? 'usd' : null,
    connected: !!opts.stripe,
  }))
  fetchProjectCharges.mockResolvedValue({ rows: [], currency: 'usd', failed: false } as never)
  fetchSubscriptionTotals.mockResolvedValue(null as never)
  return { deps, projectsRepository, pick }
}

const ga = (id: string): TrafficProvider => ({ type: 'google_analytics', connectionId: id })
const ph = (id: string): TrafficProvider => ({ type: 'posthog', connectionId: id })

async function totals(s: ReturnType<typeof setup>, range: Period, period?: 'week' | 'month') {
  return fetchWorkspaceTotalsWithPrevious(s.deps, s.projectsRepository, s.pick, 'u', range.from, range.to, 'UTC', period)
}

const week = { from: '2026-12-14', to: '2026-12-20' }

afterEach(() => jest.clearAllMocks())

describe('fetchWorkspaceTotalsWithPrevious', () => {
  it('reads a connection shared by several projects once', async () => {
    const s = setup({ traffic: [ga('g1'), ga('g1'), ph('h1'), null], visitors: { g1: [100, 120], h1: [10, 30] } })
    const res = await totals(s, week)
    expect(fetchVisitorsByPeriod).toHaveBeenCalledTimes(2)
    expect(res).toMatchObject({ totalVisitors: 150, previousVisitors: 110, hasTrafficSource: true, trafficIssues: [] })
  })

  it('leaves a failing tool out of both stretches and names it', async () => {
    const s = setup({
      traffic: [ga('g1'), ph('h1')],
      visitors: { g1: { fail: 'needs_reauth' }, h1: [40, 50] },
    })
    const res = await totals(s, week)
    // Like for like: not 50 now against 40 + whatever GA had before.
    expect(res).toMatchObject({ totalVisitors: 50, previousVisitors: 40 })
    expect(res.trafficIssues).toEqual([{ connectionId: 'g1', type: 'google_analytics', status: 'needs_reauth' }])
  })

  it('is null, not 0, when no tool answered', async () => {
    const s = setup({ traffic: [ga('g1')], visitors: { g1: { fail: 'error' } } })
    const res = await totals(s, week)
    expect(res).toMatchObject({ totalVisitors: null, previousVisitors: null, hasTrafficSource: true })
    expect(res.trafficIssues).toHaveLength(1)
  })

  it('is null without any analytics tool, and says so', async () => {
    const res = await totals(setup({ traffic: [null, null] }), week)
    expect(res).toMatchObject({ totalVisitors: null, previousVisitors: null, hasTrafficSource: false, trafficIssues: [] })
  })

  it("is null when the projects can't be read", async () => {
    const res = await totals(setup({ traffic: [ga('g1')], projectsFail: true }), week)
    expect(res).toMatchObject({ totalVisitors: null, hasTrafficSource: null })
  })

  it('gives up on a tool that hangs instead of holding up the page', async () => {
    jest.useFakeTimers()
    try {
      const s = setup({ traffic: [ga('g1'), ph('h1')], visitors: { g1: 'hang', h1: [5, 7] } })
      const pending = totals(s, week)
      await jest.advanceTimersByTimeAsync(20_000)
      const res = await pending
      expect(res).toMatchObject({ totalVisitors: 7, previousVisitors: 5 })
      expect(res.trafficIssues).toEqual([{ connectionId: 'g1', type: 'google_analytics', status: 'timeout' }])
    } finally {
      jest.useRealTimers()
    }
  })

  it('sends the days in between as their own period and leaves them out', async () => {
    // December so far against November 1–23: Nov 24–30 is read but counted nowhere.
    const s = setup({ traffic: [ph('h1')], visitors: { h1: [300, 999, 200] }, stripe: true })
    const res = await totals(s, { from: '2026-12-01', to: '2026-12-23' }, 'month')
    expect(fetchVisitorsByPeriod.mock.calls[0][2]).toEqual([
      { from: '2026-11-01', to: '2026-11-23' },
      { from: '2026-11-24', to: '2026-11-30' },
      { from: '2026-12-01', to: '2026-12-23' },
    ])
    expect(res).toMatchObject({
      totalVisitors: 200,
      previousVisitors: 300,
      totalRevenue: 300,
      previousRevenue: 100,
      previousFrom: '2026-11-01',
      previousTo: '2026-11-23',
    })
  })

  it('counts customers only in the two stretches', async () => {
    const s = setup({ traffic: [], stripe: true })
    fetchProjectCharges.mockResolvedValue({
      currency: 'usd',
      failed: false,
      rows: [
        { created: '2026-11-05T10:00:00Z', customerId: 'a' },
        { created: '2026-11-27T10:00:00Z', customerId: 'b' }, // between: neither
        { created: '2026-12-02T10:00:00Z', customerId: 'a' },
        { created: '2026-12-03T10:00:00Z', customerId: null },
        { created: '2026-12-04T10:00:00Z', customerId: null },
      ],
    } as never)
    const res = await totals(s, { from: '2026-12-01', to: '2026-12-23' }, 'month')
    // A charge with no customer is one person each.
    expect(res).toMatchObject({ customers: 3, previousCustomers: 1 })
  })

  it("doesn't count customers when Stripe couldn't be read", async () => {
    const s = setup({ traffic: [], stripe: true })
    fetchProjectCharges.mockResolvedValue({ currency: 'usd', failed: true, rows: [] } as never)
    expect(await totals(s, week)).toMatchObject({ customers: null, previousCustomers: null })
  })

  it('adds up hundreds of thousands of visitors over 25 projects exactly', async () => {
    const traffic = Array.from({ length: 25 }, (_, i) => ph(`h${i}`))
    const visitors = Object.fromEntries(traffic.map((p, i) => [p.connectionId, [1_000_000 + i, 2_000_000 + i]]))
    const res = await totals(setup({ traffic, visitors }), week)
    expect(res).toMatchObject({ totalVisitors: 50_000_300, previousVisitors: 25_000_300 })
    // All at once, not one after another.
    expect(fetchVisitorsByPeriod).toHaveBeenCalledTimes(25)
  })
})
