import {
  ConnectionNeedsSetupException,
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'
import { classifyConnectionError } from '../connections/connection-health'
import { GoogleAnalyticsDataClient } from './google-analytics-data.client'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const row = (dims: string[], metrics: (string | number)[]) => ({
  dimensionValues: dims.map(value => ({ value })),
  metricValues: metrics.map(value => ({ value: String(value) })),
})

/** Every GA request answered by `answer`; returns the request bodies. */
function mockGa(answer: (body: Record<string, any>) => Response) {
  const bodies: Record<string, any>[] = []
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>
    bodies.push(body)
    return answer(body)
  }) as never)
  return bodies
}

const client = () => new GoogleAnalyticsDataClient('t', 'conn-1')
const errorOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e)

afterEach(() => jest.restoreAllMocks())

describe('GA Data API failures', () => {
  it('a property that was deleted or whose access was removed asks to pick another property', async () => {
    mockGa(() =>
      json(
        {
          error: {
            code: 403,
            message: 'User does not have sufficient permissions for this property.',
            status: 'PERMISSION_DENIED',
          },
        },
        403,
      ),
    )
    const err = await errorOf(client().fetchVisitorsTotal('1', '2026-12-01', '2026-12-07'))
    expect(err).toBeInstanceOf(ConnectionNeedsSetupException)
    expect(classifyConnectionError(err)).toBe('needs_setup')
  })

  it('a missing scope or dead token asks for a reconnect', async () => {
    mockGa(() =>
      json({ error: { message: 'Request had insufficient authentication scopes.' } }, 403),
    )
    expect(await errorOf(client().fetchVisitorsTotal('1', 'today', 'today'))).toBeInstanceOf(
      IntegrationReauthRequiredException,
    )
    jest.restoreAllMocks()
    mockGa(() => json({ error: { message: 'Invalid Credentials' } }, 401))
    expect(await errorOf(client().fetchVisitorsTotal('1', 'today', 'today'))).toBeInstanceOf(
      IntegrationReauthRequiredException,
    )
  })

  it('quota exhaustion is a "try later" error, not a reconnect', async () => {
    mockGa(() =>
      json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Exhausted property tokens' } }, 429),
    )
    const err = await errorOf(client().fetchVisitorsTotal('1', 'today', 'today'))
    expect(err).toBeInstanceOf(IntegrationUpstreamException)
    expect(classifyConnectionError(err)).toBe('error')
    expect(JSON.stringify((err as IntegrationUpstreamException).getResponse())).toContain('quota')
  })

  it('a disabled Data API is an operator problem, not a reconnect', async () => {
    mockGa(() =>
      json({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, 403),
    )
    expect(await errorOf(client().fetchVisitorsTotal('1', 'today', 'today'))).toBeInstanceOf(
      IntegrationUpstreamException,
    )
  })

  it('an incompatible dimension/metric request is an upstream error', async () => {
    mockGa(() =>
      json({ error: { code: 400, message: 'Please remove advertiserAdCost; it is incompatible.' } }, 400),
    )
    expect(
      await errorOf(client().fetchCampaignCosts('1', '2026-12-01', '2026-12-07', 'usd')),
    ).toBeInstanceOf(IntegrationUpstreamException)
  })

  it('the error sent to the browser never carries the token', async () => {
    mockGa(() => json({ error: { message: 'nope' } }, 500))
    const err = (await errorOf(
      new GoogleAnalyticsDataClient('ya29.secret-token', 'c').fetchVisitorsTotal('1', 'today', 'today'),
    )) as IntegrationUpstreamException
    expect(JSON.stringify(err.getResponse())).not.toContain('ya29')
  })
})

describe('empty and tiny properties', () => {
  it('a property with no data yet answers zeros, not errors', async () => {
    mockGa(() => json({ rowCount: 0 }))
    const c = client()
    await expect(c.fetchVisitorsTotal('1', '2026-12-01', '2026-12-07')).resolves.toBe(0)
    await expect(c.fetchTodayMetric('1', 'sessions')).resolves.toBe('0')
    await expect(c.fetchPagesList('1', 'today', 'today', 10)).resolves.toEqual([])
    await expect(c.fetchCampaignVisitors('1', 'today', 'today')).resolves.toEqual([])
    await expect(c.fetchVisitorsByPeriod('1', [{ from: '2026-12-01', to: '2026-12-07' }])).resolves.toEqual([0])
    await expect(c.fetchCampaignCosts('1', 'today', 'today', null)).resolves.toEqual({
      rows: [],
      currency: null,
      restricted: false,
    })
  })
})

describe('GA placeholder rows', () => {
  it('drops the "(other)" long-tail bucket from the pages list', async () => {
    mockGa(() => json({ rows: [row(['/'], [50, 20]), row(['(other)'], [900, 400]), row(['/pricing'], [10, 5])] }))
    const pages = await client().fetchPagesList('1', 'today', 'today', 10)
    expect(pages.map(p => p.path)).toEqual(['/', '/pricing'])
  })

  it('drops countries GA could not place', async () => {
    mockGa(() => json({ rows: [row(['qa', 'Qatar'], [3]), row(['(not set)', '(not set)'], [2])] }))
    await expect(client().fetchCountriesList('1', 'today', 'today', 10)).resolves.toEqual([
      { countryCode: 'QA', countryName: 'Qatar', visitors: 3 },
    ])
  })

  it('campaign visitors skip (direct) / (organic) / (not set): no UTM tags means no campaigns', async () => {
    mockGa(() =>
      json({
        rows: [
          row(['(not set)', '(direct)', '(none)'], [500]),
          row(['(not set)', '(organic)', 'organic'], [300]),
          row(['(not set)', '(not set)', '(not set)'], [20]),
          row(['42', 'Spring sale', 'cpc'], [7]),
        ],
      }),
    )
    await expect(client().fetchCampaignVisitors('1', 'today', 'today')).resolves.toEqual([
      { id: '42', name: 'Spring sale', medium: 'cpc', visitors: 7 },
    ])
  })
})

describe('campaign costs', () => {
  it('keeps only campaigns with spend or clicks and asks for the revenue currency', async () => {
    const bodies = mockGa(() =>
      json({
        rows: [row(['1', 'Brand'], ['12.5', 30]), row(['(not set)', '(direct)'], ['0', 0])],
        metadata: { currencyCode: 'eur' },
      }),
    )
    const costs = await client().fetchCampaignCosts('1', '2026-12-01', '2026-12-07', 'eur')
    expect(costs).toEqual({
      rows: [{ id: '1', name: 'Brand', cost: 12.5, clicks: 30 }],
      currency: 'EUR',
      restricted: false,
    })
    expect(bodies[0].currencyCode).toBe('EUR')
  })

  it('reports the property currency when GA ignores ours', async () => {
    mockGa(() => json({ rows: [row(['1', 'Brand'], ['10', 1])], metadata: { currencyCode: 'USD' } }))
    const costs = await client().fetchCampaignCosts('1', 'today', 'today', 'QAR')
    expect(costs.currency).toBe('USD')
  })

  it('flags restricted cost data', async () => {
    mockGa(() =>
      json({
        metadata: {
          schemaRestrictionResponse: {
            activeMetricRestrictions: [{ restrictedMetricTypes: ['COST_DATA', 'REVENUE_DATA'] }],
          },
        },
      }),
    )
    expect((await client().fetchCampaignCosts('1', 'today', 'today', null)).restricted).toBe(true)
  })
})

describe('large properties', () => {
  it('asks for every source × day row, so a year of a busy site is not cut to random days', async () => {
    const days = 365
    const sources = 60 // 21,900 rows: over the old 10,000 cap
    const rows: ReturnType<typeof row>[] = []
    for (let d = 0; d < days; d++) {
      for (let s = 0; s < sources; s++) rows.push(row([`src${s}`, `2026${String(d).padStart(4, '0')}`], [1]))
    }
    const bodies = mockGa(body => json({ rows: rows.slice(0, body.limit), rowCount: rows.length }))
    const out = await client().fetchSourcesByBucket('1', '2026-01-01', '2026-12-31', 'daily')
    expect(out).toHaveLength(days * sources)
    expect(bodies[0].limit).toBeGreaterThanOrEqual(100_000)
  })

  it('campaign reports are not capped at a few thousand rows', async () => {
    const bodies = mockGa(() => json({}))
    await client().fetchCampaignCosts('1', 'today', 'today', null)
    await client().fetchCampaignVisitors('1', 'today', 'today')
    expect(bodies.every(b => b.limit >= 100_000)).toBe(true)
  })

  it('caps the pages list at what GA can rank cheaply', async () => {
    const bodies = mockGa(() => json({}))
    await client().fetchPagesList('1', 'today', 'today', 10_000)
    await client().fetchPagesList('1', 'today', 'today', 0)
    expect(bodies.map(b => b.limit)).toEqual([250, 1])
  })

  it('splits many periods into 4-range reports and keeps their order', async () => {
    const periods = Array.from({ length: 9 }, (_, i) => ({
      from: `2026-0${1 + Math.floor(i / 3)}-0${1 + (i % 3)}`,
      to: `2026-0${1 + Math.floor(i / 3)}-0${1 + (i % 3)}`,
    }))
    const bodies = mockGa(body => {
      const ranges = body.dateRanges as { name: string }[]
      // GA leaves out ranges with no users; one range has no name dimension.
      const rowsOut = ranges
        .filter(r => r.name !== 'p5')
        .map(r =>
          ranges.length === 1
            ? row([], [Number(r.name.slice(1)) * 10])
            : row([r.name], [Number(r.name.slice(1)) * 10]),
        )
      return json({ rows: rowsOut })
    })
    const out = await client().fetchVisitorsByPeriod('1', periods)
    expect(out).toEqual([0, 10, 20, 30, 40, 0, 60, 70, 80])
    expect(bodies.map(b => b.dateRanges.length)).toEqual([4, 4, 1])
  })
})
