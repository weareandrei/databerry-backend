// The OAuth service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { GoogleAnalyticsViewsService } = require('./views.service') as typeof import('./views.service')

type Body = { dateRanges: { name?: string }[] }

function setup(rowsFor: (body: Body) => [string, number][]) {
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const rows = rowsFor(JSON.parse(String(init?.body)) as Body).map(([key, value]) => ({
      dimensionValues: [{ value: key }],
      metricValues: [{ value: String(value) }],
    }))
    return new Response(JSON.stringify({ rows }), { status: 200 })
  }) as never)
  const oauth = {
    verifyOwnership: jest.fn(),
    ensureFreshToken: async () => 't',
    getPropertyId: async () => '1',
    markHealthy: jest.fn(),
  }
  const service = new GoogleAnalyticsViewsService(oauth as never, {} as never)
  return (viewType: string, from: string, to: string, bucketSize?: 'day' | 'week' | 'month') =>
    service.fetchChartData('c', viewType, 'u', from, to, 'weekly', 'UTC', bucketSize)
}

afterEach(() => jest.restoreAllMocks())

describe('GA chart data with bucketSize', () => {
  it('asks for people per week instead of adding up days', async () => {
    const fetchChart = setup(body => body.dateRanges.map((r, i) => [r.name ?? '', 10 + i]))
    expect(await fetchChart('ga_users_today', '2026-03-26', '2026-04-08', 'week')).toEqual({
      points: [
        { label: 'Mar 26–Apr 1', value: 10 },
        { label: 'Apr 2–8', value: 11 },
      ],
    })
  })

  it('adds up sessions from days', async () => {
    const fetchChart = setup(() => [['20260331', 3], ['20260401', 4], ['20260402', 5]])
    expect(await fetchChart('ga_sessions_today', '2026-03-01', '2026-04-08', 'month')).toEqual({
      points: [
        { label: 'Mar', value: 3 },
        { label: 'Apr', value: 9 },
      ],
    })
  })

  it('keeps one point per weekday without it', async () => {
    const fetchChart = setup(() => [['20260401', 4]])
    expect(await fetchChart('ga_sessions_today', '2026-04-01', '2026-04-02')).toEqual({
      points: [
        { label: 'Wed', value: 4 },
        { label: 'Thu', value: 0 },
      ],
    })
  })
})
