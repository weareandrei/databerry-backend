// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { GoogleAnalyticsDataClient } from '../google-analytics/google-analytics-data.client'
import type { PeriodFetchContext } from './overview-types'
/* eslint-disable @typescript-eslint/no-require-imports */
const { fetchPeriodChart } =
  require('./chart/period-chart') as typeof import('./chart/period-chart')
const { fetchOverviewNumbers } = require('./numbers') as typeof import('./numbers')
const { fetchJourney } = require('./journey') as typeof import('./journey')
const { fetchBestDays } = require('./revenue/best-days') as typeof import('./revenue/best-days')
const { fetchInsights } = require('./insights/fetch-insights') as typeof import('./insights/fetch-insights')
/* eslint-enable @typescript-eslint/no-require-imports */

type Query = { query: string; values: Record<string, string> }
type Charge = { id: string; amount: number; created: string; customer_id: string | null }

const charge = (id: string, amount: number, created: string, customer_id: string | null = null) => ({
  id,
  amount,
  created,
  customer_id,
})

/** PostHog over a mocked `fetch`, Stripe over a fake repository. */
function setup(opts: {
  posthog?: (q: Query) => unknown[][]
  charges?: Charge[]
  earlierPayers?: string[]
  stripeFails?: boolean
}) {
  const queries: Query[] = []
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const { query } = JSON.parse(String(init?.body)) as { query: Query }
    queries.push(query)
    if (!opts.posthog) return new Response('{}', { status: 500 })
    return new Response(JSON.stringify({ results: opts.posthog(query) }), { status: 200 })
  }) as never)

  const stripe = opts.charges || opts.stripeFails ? [{ id: 's1', type: 'stripe_manual' }] : []
  const deps = {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    health: { markOk: jest.fn(), markFailure: jest.fn().mockResolvedValue('error') },
    posthogCredentialsService: {
      getCredentials: async () => ({ apiKey: 'k', projectId: '1', host: 'https://us.posthog.com' }),
    },
    connectionsRepository: {
      findTypeByConnectionId: async () => ({ data: { type: 'stripe_manual' } }),
      findStripeAccountId: async () => ({ data: { stripe_account_id: 'acct_1' } }),
      findTrackedProductIds: async () => ({ data: { tracked_product_ids: [] }, error: null }),
    },
    stripeRepository: {
      findAccountDefaultCurrency: async () => ({ data: { default_currency: 'usd' }, error: null }),
      findSucceededChargesInRange: async (_a: string, from: string, to: string) =>
        opts.stripeFails
          ? { data: null, error: { message: 'down' } }
          : {
              data: (opts.charges ?? [])
                .filter(c => c.created >= from && c.created < to)
                .map(c => ({ ...c, currency: 'usd' })),
              error: null,
            },
      findEarlierPayers: async (_a: string, ids: string[]) => ({
        data: (opts.earlierPayers ?? [])
          .filter(id => ids.includes(id))
          .map(customer_id => ({ customer_id })),
        error: null,
      }),
      findCustomersByIds: async () => ({ data: [], error: null }),
    },
    scope: {
      preferredTrafficConnection: async () => null,
      resolveProjectConnections: async (_u: string, _p: string, purpose: string) =>
        purpose === 'revenue'
          ? stripe
          : opts.posthog && purpose === 'traffic'
            ? [{ id: 'c1', type: 'posthog' }]
            : [],
    },
  } as never
  const ctx: PeriodFetchContext = {
    userId: 'u',
    projectId: 'p',
    tz: 'America/New_York',
    provider: opts.posthog ? { type: 'posthog', connectionId: 'c1' } : null,
    projectSettings: {
      projectId: 'p',
      conversionConnectionId: 'c1',
      conversionEvent: 'signed_up',
      keyTiles: null,
    },
    trafficStatus: null,
  }
  return { deps, ctx, queries }
}

afterEach(() => jest.restoreAllMocks())

describe('fetchPeriodChart', () => {
  it('counts weekly visitors per week and puts revenue on local days', async () => {
    const { deps, ctx, queries } = setup({
      posthog: q => (q.query.includes('multiIf') ? [[0, 40], [1, 50]] : [[70]]),
      // 1:00 UTC on Apr 9 is still Apr 8 in New York; the first is Mar 25 there.
      charges: [charge('a', 1000, '2026-03-26T03:00:00Z'), charge('b', 250, '2026-04-09T01:00:00Z')],
    })
    const res = await fetchPeriodChart(
      deps,
      ctx,
      { from: '2026-03-26', to: '2026-04-08' },
      'week',
      'visitors',
      'revenue',
    )
    expect(res.buckets).toEqual([
      { label: 'Mar 26–Apr 1', start: '2026-03-26', total: 40, bySource: [], secondary: 0 },
      { label: 'Apr 2–8', start: '2026-04-02', total: 50, bySource: [], secondary: 2.5 },
    ])
    // People, not weeks added up.
    expect(res).toMatchObject({ totalPrimary: 70, totalSecondary: 2.5, providerStatus: 'ok' })
    expect(queries.find(q => q.query.includes('multiIf'))?.values).toEqual({
      end0: '2026-04-01',
      dateFrom: '2026-03-26',
      dateTo: '2026-04-08',
    })
  })

  it('works a rate out from its parts', async () => {
    const { deps, ctx } = setup({
      posthog: q =>
        q.query.includes('$session_id')
          ? [['2026-04-01', 10], ['2026-04-02', 90]]
          : [['2026-04-01', 5], ['2026-04-02', 5]],
    })
    const res = await fetchPeriodChart(
      deps,
      ctx,
      { from: '2026-04-01', to: '2026-04-30' },
      'month',
      'conversions',
      'conversion_rate',
      new Date('2026-04-10T12:00:00Z'),
    )
    // 50% one day and 5.6% the next is 10% of everyone.
    expect(res.buckets).toEqual([
      { label: 'Apr', start: '2026-04-01', partial: true, total: 10, bySource: [], secondary: 10 },
    ])
  })

  it('leaves the days after today empty, and reads only up to today', async () => {
    const { deps, ctx, queries } = setup({
      posthog: q =>
        q.query.includes(' AS src')
          ? []
          : q.query.includes('GROUP BY')
            ? [['2026-04-07', 4], ['2026-04-08', 6]]
            : [[10]],
    })
    const res = await fetchPeriodChart(
      deps,
      ctx,
      { from: '2026-04-06', to: '2026-04-12' },
      'day',
      'pageviews',
      null,
      new Date('2026-04-08T12:00:00Z'),
    )
    expect(res.buckets.map(b => [b.label, b.total, b.partial ?? false, b.future ?? false])).toEqual([
      ['Mon', 0, false, false],
      ['Tue', 4, false, false],
      ['Wed', 6, true, false],
      ['Thu', 0, false, true],
      ['Fri', 0, false, true],
      ['Sat', 0, false, true],
      ['Sun', 0, false, true],
    ])
    expect(res.totalPrimary).toBe(10)
    expect(JSON.stringify(queries.map(q => q.values))).not.toContain('2026-04-12')
  })

  it('gives days their sources, next to a count of people', async () => {
    const { deps, ctx } = setup({
      posthog: q =>
        q.query.includes(' AS src')
          ? [['2026-04-02', 'google.com', 6], ['2026-04-02', '', 5]]
          : q.query.includes('GROUP BY')
            ? [['2026-04-02', 10]]
            : [[10]],
    })
    const range = { from: '2026-04-01', to: '2026-04-02' }
    const res = await fetchPeriodChart(deps, ctx, range, 'day', 'visitors', null)
    expect(res.buckets.map(b => [b.label, b.total, b.bySource.map(s => [s.source, s.value])])).toEqual([
      ['Wed', 0, []],
      ['Thu', 10, [['google', 6], ['direct', 5]]],
    ])
  })

  it('says when revenue could not be read in full', async () => {
    const { deps, ctx } = setup({ stripeFails: true })
    const range = { from: '2026-04-01', to: '2026-04-02' }
    expect(await fetchPeriodChart(deps, ctx, range, 'day', 'revenue', null)).toMatchObject({
      primaryUnavailable: true,
      trafficProvider: null,
    })
  })
})

describe('fetchOverviewNumbers', () => {
  const range = { from: '2026-04-02', to: '2026-04-08' }

  it('compares with the days before', async () => {
    const { deps, ctx } = setup({
      posthog: q => (q.query.includes('multiIf') ? [[0, 80], [1, 100]] : []),
      charges: [charge('a', 100, '2026-04-01T12:00:00Z'), charge('b', 300, '2026-04-02T12:00:00Z')],
    })
    expect(await fetchOverviewNumbers(deps, ctx, range, ['visitors', 'revenue', 'pageviews'])).toEqual({
      numbers: {
        visitors: { value: 100, previous: 80 },
        revenue: { value: 3, previous: 1 },
        pageviews: { value: 0, previous: null },
      },
      previousFrom: '2026-03-26',
      previousTo: '2026-04-01',
      revenueCurrency: 'usd',
      trafficProvider: 'posthog',
      providerStatus: 'ok',
      providerConnectionId: 'c1',
    })
  })

  it('is null for what is not connected', async () => {
    const { deps, ctx } = setup({})
    const res = await fetchOverviewNumbers(deps, ctx, range, ['visitors', 'revenue'])
    expect(res.numbers).toEqual({ visitors: null, revenue: null })
  })
})

describe('fetchJourney', () => {
  const range = { from: '2026-04-01', to: '2026-04-08' }

  it('counts only people who pay for the first time', async () => {
    const { deps, ctx } = setup({
      posthog: q => (q.query.includes('person_id') ? [[500]] : [['2026-04-02', 20]]),
      charges: [
        charge('a', 100, '2026-04-02T12:00:00Z', 'new'),
        charge('b', 100, '2026-04-03T12:00:00Z', 'new'),
        charge('c', 100, '2026-04-03T12:00:00Z', 'old'),
        charge('d', 100, '2026-04-03T12:00:00Z'),
      ],
      earlierPayers: ['old'],
    })
    expect(await fetchJourney(deps, ctx, range)).toEqual({
      visitors: 500,
      signups: 20,
      customers: 1,
      signupEvent: 'signed_up',
      missing: [],
      failed: [],
      providerStatus: 'ok',
      providerConnectionId: 'c1',
    })
  })

  it('names what is missing', async () => {
    const { deps, ctx } = setup({})
    ctx.projectSettings = { ...ctx.projectSettings, conversionEvent: null }
    expect(await fetchJourney(deps, ctx, range)).toEqual({
      visitors: null,
      signups: null,
      customers: null,
      signupEvent: null,
      missing: ['traffic', 'signup_event', 'stripe'],
      failed: [],
    })
  })

  it('names what is set up but failed, apart from what is missing', async () => {
    const { deps, ctx } = setup({ stripeFails: true })
    ctx.provider = { type: 'posthog', connectionId: 'c1' }
    expect(await fetchJourney(deps, ctx, range)).toEqual({
      visitors: null,
      signups: null,
      customers: null,
      signupEvent: 'signed_up',
      missing: [],
      failed: ['traffic', 'signup_event', 'stripe'],
      providerStatus: 'error',
      providerConnectionId: 'c1',
    })
  })

  it('keeps more signups than visitors as they are', async () => {
    // The event fires on every login, say: the tools' own numbers, not capped.
    const { deps, ctx } = setup({
      posthog: q => (q.query.includes('person_id') ? [[3]] : [['2026-04-02', 7]]),
    })
    expect(await fetchJourney(deps, ctx, range)).toMatchObject({ visitors: 3, signups: 7, failed: [] })
  })
})

it('fetchBestDays adds up each local day and sorts by revenue', async () => {
  const { deps } = setup({
    charges: [
      charge('a', 100, '2026-04-02T12:00:00Z'),
      charge('b', 150, '2026-04-03T03:00:00Z'),
      charge('c', 200, '2026-04-04T12:00:00Z'),
    ],
  })
  const range = { from: '2026-04-01', to: '2026-04-08' }
  expect(await fetchBestDays(deps, 'u', 'p', range, 1, 'America/New_York')).toEqual({
    days: [{ date: '2026-04-02', revenue: 2.5 }],
    currency: 'usd',
  })
})

describe('fetchInsights', () => {
  const range = { from: '2026-04-02', to: '2026-04-08' }
  const projects = {
    findByUserId: async () => ({
      data: [
        { id: 'p1', name: 'Acme', website_url: 'https://www.acme.app/x' },
        { id: 'p2', name: 'Side', website_url: null },
      ],
      error: null,
    }),
  } as never
  const payments = [
    ...[1, 2, 3].map(i => charge(`was${i}`, 1000, '2026-03-30T12:00:00Z')),
    ...[1, 2, 3].map(i => charge(`now${i}`, 2000, '2026-04-03T12:00:00Z')),
  ]

  it('tells news of a shared connection once, and survives a failing tool', async () => {
    const { deps } = setup({
      charges: payments,
      posthog: () => {
        throw new Error('PostHog is down')
      },
    })
    const insights = await fetchInsights(deps, projects, {} as never, 'u', range, 'UTC')
    expect(insights.map(i => [i.projectId, i.title])).toEqual([['p1', 'acme.app revenue is up 100%']])
  })
})

it('GA counts visitors of six months in two reports', async () => {
  const bodies: { dateRanges: { name: string }[]; dimensions?: { name: string }[] }[] = []
  // Like GA: it names the rows itself when there are several ranges, and refuses to be asked for it.
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as (typeof bodies)[number]
    bodies.push(body)
    if (body.dimensions?.some(d => d.name === 'dateRange')) {
      return new Response('Field dateRange is not a dimension.', { status: 400 })
    }
    const several = body.dateRanges.length > 1
    const rows = body.dateRanges
      .filter(r => r.name !== 'p2')
      .map(r => ({
        ...(several ? { dimensionValues: [{ value: r.name }] } : {}),
        metricValues: [{ value: String(Number(r.name.slice(1)) * 10 + 1) }],
      }))
    return new Response(JSON.stringify({ rows }), { status: 200 })
  }) as never)
  const months = Array.from({ length: 6 }, (_, i) => ({ from: `2026-0${i + 1}-01`, to: `2026-0${i + 1}-28` }))
  const client = new GoogleAnalyticsDataClient('t', 'g1')
  expect(await client.fetchVisitorsByPeriod('1', months)).toEqual([1, 11, 0, 31, 41, 51])
  expect(bodies.map(b => b.dateRanges.length)).toEqual([4, 2])
  // The fifth is alone in its report, so its row has no name.
  expect(await client.fetchVisitorsByPeriod('1', months.slice(0, 5))).toEqual([1, 11, 0, 31, 41])
})
