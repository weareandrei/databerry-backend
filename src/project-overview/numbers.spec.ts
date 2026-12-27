process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import type { DailyParts } from './chart/metric-by-period'
import type { PeriodFetchContext } from './overview-types'

jest.mock('./traffic/visitors-by-period', () => ({ fetchVisitorsByPeriod: jest.fn() }))
jest.mock('./chart/metric-by-period', () => ({
  ...jest.requireActual('./chart/metric-by-period'),
  fetchDailyParts: jest.fn(),
}))

/* eslint-disable @typescript-eslint/no-require-imports */
const { fetchOverviewNumbers } = require('./numbers') as typeof import('./numbers')
const { fetchVisitorsByPeriod } =
  require('./traffic/visitors-by-period') as jest.Mocked<typeof import('./traffic/visitors-by-period')>
const { fetchDailyParts, valueOfPeriod } =
  require('./chart/metric-by-period') as jest.Mocked<typeof import('./chart/metric-by-period')>
/* eslint-enable @typescript-eslint/no-require-imports */

const deps = { logger: { warn: jest.fn() } } as never
const ctx = (): PeriodFetchContext => ({
  userId: 'u',
  projectId: 'p',
  tz: 'UTC',
  provider: { type: 'posthog', connectionId: 'c1' },
  projectSettings: { projectId: 'p', conversionConnectionId: 'c1', conversionEvent: 'signed_up', keyTiles: null },
  trafficStatus: null,
})

/** Revenue in cents per day. */
const revenue = (days: Record<string, number>): DailyParts => ({
  kind: 'count',
  scale: 1 / 100,
  currency: 'usd',
  days: new Map(Object.entries(days).map(([d, sum]) => [d, { sum, per: 0 }])),
})

afterEach(() => jest.clearAllMocks())

describe('fetchOverviewNumbers', () => {
  // Monday to Wednesday of a week.
  const weekSoFar = { from: '2026-12-21', to: '2026-12-23' }

  it('compares a week so far with the same weekdays of last week', async () => {
    fetchVisitorsByPeriod.mockResolvedValue([90, 400, 120])
    const res = await fetchOverviewNumbers(deps, ctx(), weekSoFar, ['visitors'], 'week')
    expect(fetchVisitorsByPeriod.mock.calls[0][2]).toEqual([
      { from: '2026-12-14', to: '2026-12-16' },
      { from: '2026-12-17', to: '2026-12-20' }, // Thu–Sun: read, counted nowhere
      weekSoFar,
    ])
    expect(res).toMatchObject({
      numbers: { visitors: { value: 120, previous: 90 } },
      previousFrom: '2026-12-14',
      previousTo: '2026-12-16',
    })
  })

  it('keeps the days right before when no period is given', async () => {
    fetchVisitorsByPeriod.mockResolvedValue([80, 120])
    const res = await fetchOverviewNumbers(deps, ctx(), weekSoFar, ['visitors'])
    expect(res).toMatchObject({ previousFrom: '2026-12-18', previousTo: '2026-12-20' })
    expect(res.numbers.visitors).toEqual({ value: 120, previous: 80 })
  })

  it('has nothing to compare with when nobody came before', async () => {
    fetchVisitorsByPeriod.mockResolvedValue([0, 12])
    const res = await fetchOverviewNumbers(deps, ctx(), weekSoFar, ['visitors'])
    expect(res.numbers.visitors).toEqual({ value: 12, previous: null })
  })

  it('is null, not 0, when the tool failed or isn\'t there', async () => {
    fetchVisitorsByPeriod.mockResolvedValue(null)
    fetchDailyParts.mockResolvedValue(null)
    const res = await fetchOverviewNumbers(deps, ctx(), weekSoFar, ['visitors', 'revenue', 'conversion_rate'])
    expect(res.numbers).toEqual({ visitors: null, revenue: null, conversion_rate: null })
    const none = await fetchOverviewNumbers(deps, { ...ctx(), provider: null }, weekSoFar, ['visitors'])
    expect(none.numbers.visitors).toBeNull()
  })

  it('reads revenue once over both stretches and leaves the days between out', async () => {
    fetchDailyParts.mockResolvedValue(
      revenue({ '2026-11-05': 10_000, '2026-11-27': 99_999, '2026-12-02': 25_050 }),
    )
    const res = await fetchOverviewNumbers(deps, ctx(), { from: '2026-12-01', to: '2026-12-23' }, ['revenue'], 'month')
    expect(fetchDailyParts.mock.calls[0][3]).toEqual({ from: '2026-11-01', to: '2026-12-23' })
    expect(res.numbers.revenue).toEqual({ value: 250.5, previous: 100 })
    expect(res.revenueCurrency).toBe('usd')
  })

  it('gives a rate as null when there was nothing to divide by, never NaN', async () => {
    fetchDailyParts.mockResolvedValue({
      kind: 'rate',
      scale: 100,
      days: new Map([['2026-12-22', { sum: 0, per: 0 }]]),
    })
    const res = await fetchOverviewNumbers(deps, ctx(), weekSoFar, ['conversion_rate'])
    expect(res.numbers.conversion_rate).toEqual({ value: 0, previous: null })
    expect(JSON.stringify(res)).not.toMatch(/NaN|Infinity/)
  })
})

describe('valueOfPeriod at scale', () => {
  const range = { from: '2026-01-01', to: '2026-12-31' }

  it('adds 100k charges of $19.99 to the cent', () => {
    const days = new Map<string, { sum: number; per: number }>()
    for (let i = 0; i < 100_000; i++) {
      const day = `2026-${String((i % 12) + 1).padStart(2, '0')}-15`
      days.set(day, { sum: (days.get(day)?.sum ?? 0) + 1999, per: 0 })
    }
    expect(valueOfPeriod({ kind: 'count', scale: 1 / 100, days }, range)).toBe(1_999_000)
  })

  it('weighs a rate by its sessions, not by the day', () => {
    const days = new Map([
      ['2026-03-01', { sum: 1, per: 10 }], // 10% of a quiet day
      ['2026-03-02', { sum: 100, per: 10_000 }], // 1% of a busy one
    ])
    expect(valueOfPeriod({ kind: 'rate', scale: 100, days }, range)).toBeCloseTo(1.0089, 3)
  })

  it('is 0 for a count with no days, null for a rate', () => {
    expect(valueOfPeriod({ kind: 'count', scale: 1, days: new Map() }, range)).toBe(0)
    expect(valueOfPeriod({ kind: 'rate', scale: 100, days: new Map() }, range)).toBeNull()
  })
})
