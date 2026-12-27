import { fetchProjectNumbers } from './project-numbers'

const chart = (n: number, total: number, secondary: number | null = null) => ({
  buckets: Array.from({ length: n }, () => ({ total, secondary })),
  primaryUnavailable: false,
  secondaryUnavailable: secondary === null,
})

function overview(over: Record<string, jest.Mock> = {}) {
  return {
    fetchPeriodChart: jest.fn(async (_u, _p, range: { from: string; to: string }, mode: string) =>
      chart(mode === 'day' ? 31 : 13, 100, 5),
    ),
    fetchHourChart: jest.fn(async () => chart(24, 4, 1)),
    fetchSources: jest.fn(async () => ({ sources: [{ label: 'Google', visitors: 300 }] })),
    fetchSubscriptions: jest.fn(async () => ({ connected: false })),
    ...over,
  }
}

// 2026-12-09 06:30 in London (UTC in winter).
const NOW = new Date('2026-12-09T06:30:00Z')

describe('fetchProjectNumbers', () => {
  it('reads everything for the asking user only', async () => {
    const o = overview()
    await fetchProjectNumbers(
      o as never,
      'user-1',
      { id: 'p1', name: 'a.app' },
      'Europe/London',
      NOW,
    )
    for (const m of [o.fetchPeriodChart, o.fetchHourChart, o.fetchSources, o.fetchSubscriptions]) {
      for (const call of m.mock.calls) expect(call.slice(0, 2)).toEqual(['user-1', 'p1'])
    }
  })

  it('counts today as part of a day, so the month is on pace', async () => {
    const p = await fetchProjectNumbers(
      overview() as never,
      'u',
      { id: 'p', name: 'a' },
      'Europe/London',
      NOW,
    )
    expect(p.monthly.currentMonthDaysElapsed).toBeCloseTo(8.25)
    expect(p.monthly.currentMonthDays).toBe(31)
    expect(p.daily.labels.at(-1)).toBe('2026-12-08')
    expect(p.hourly.labels).toHaveLength(24)
  })

  it('leaves a failed tool’s column empty and keeps the rest', async () => {
    const o = overview({
      fetchPeriodChart: jest.fn(async (_u, _p, _r, mode: string, primary: string) => {
        if (primary === 'visitors') throw new Error('rate limited')
        return chart(mode === 'day' ? 31 : 13, 7)
      }),
    })
    const p = await fetchProjectNumbers(o as never, 'u', { id: 'p', name: 'a' }, 'UTC', NOW)
    expect(p.daily.metrics.visitors?.every(v => v === null)).toBe(true)
    expect(p.daily.metrics.signups?.every(v => v === 7)).toBe(true)
  })

  it('drops sources when the week before couldn’t be read, instead of calling them all new', async () => {
    const fetchSources = jest
      .fn()
      .mockResolvedValueOnce({ sources: [{ label: 'Google', visitors: 300 }] })
      .mockRejectedValueOnce(new Error('timeout'))
    const p = await fetchProjectNumbers(
      overview({ fetchSources }) as never,
      'u',
      { id: 'p', name: 'a' },
      'UTC',
      NOW,
    )
    expect(p.sources).toEqual([])
  })

  it('pairs each source with its week before', async () => {
    const fetchSources = jest
      .fn()
      .mockResolvedValueOnce({
        sources: [
          { label: 'Google', visitors: 300 },
          { label: 'Reddit', visitors: 90 },
        ],
      })
      .mockResolvedValueOnce({ sources: [{ label: 'Google', visitors: 280 }] })
    const p = await fetchProjectNumbers(
      overview({ fetchSources }) as never,
      'u',
      { id: 'p', name: 'a' },
      'UTC',
      NOW,
    )
    expect(p.sources).toEqual([
      { label: 'Google', last7: 300, prev7: 280 },
      { label: 'Reddit', last7: 90, prev7: 0 },
    ])
  })
})
