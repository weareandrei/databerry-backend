import { parseAnswer } from './parse-answer'
import { computeSignals, computeSituation, table, type ProjectNumbers } from './signals'

const days = Array.from({ length: 31 }, (_, i) => new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(0, 10))
const flat = (v: number) => days.map(() => v)

function project(over: Partial<ProjectNumbers['daily']['metrics']> = {}, sources: ProjectNumbers['sources'] = []): ProjectNumbers {
  return {
    name: 'example.app',
    currency: 'usd',
    hourly: { labels: [], metrics: {} },
    daily: { labels: days, metrics: { visitors: flat(400), signups: flat(12), ...over } },
    monthly: { labels: [], metrics: {}, currentMonthDaysElapsed: 22, currentMonthDays: 31 },
    sources,
    subscriptions: null,
  }
}

describe('computeSignals', () => {
  it('flags sign-ups stopping while traffic holds', () => {
    const signups = days.map((_, i) => (i >= 27 ? 0 : 12))
    const notable = computeSignals(project({ signups })).filter(s => s.notable).map(s => s.what)
    expect(notable).toContain('Sign-ups, yesterday vs a usual Monday: 0 vs 12 (-100%)')
    expect(notable.some(w => w.startsWith('Visitors'))).toBe(false)
  })

  it('leaves big swings on tiny numbers alone', () => {
    const visitors = days.map((_, i) => (i >= 24 ? 9 : 2))
    const signals = computeSignals(project({ visitors, signups: flat(0) }))
    expect(signals.filter(s => s.notable)).toEqual([])
    // Both sides zero says nothing at all.
    expect(signals.some(s => s.what.startsWith('Sign-ups'))).toBe(false)
  })

  it('names a source that dried up, but not a small one', () => {
    const notable = computeSignals(
      project({}, [
        { label: 'Google', last7: 400, prev7: 900 },
        { label: 'Bing', last7: 1, prev7: 12 },
      ]),
    ).filter(s => s.notable)
    expect(notable.map(s => s.what)).toEqual(['Visitors from Google, last 7 days vs the 7 before: 400 vs 900 (-56%)'])
  })
})

describe('table', () => {
  it('is one header and plain numbers, leaving out tools that aren’t there', () => {
    expect(table(['a', 'b'], { visitors: [1, 2.345], revenue: [null, null] }, 'usd')).toBe('period,visitors\na,1\nb,2.3')
  })
})

describe('parseAnswer', () => {
  it('reads stable as no insights', () => {
    expect(parseAnswer('{"stable":true,"insights":[]}')).toEqual({ stable: true, insights: [] })
  })

  it('keeps at most 3 and fixes unknown values', () => {
    const one = { title: 'T', detail: 'D', metric: 'signups', direction: 'sideways', tone: 'good', importance: 7 }
    const parsed = parseAnswer(JSON.stringify({ stable: false, insights: [one, one, one, one] }))
    expect(parsed?.insights).toHaveLength(3)
    expect(parsed?.insights[0]).toMatchObject({ direction: 'flat', tone: 'good', importance: 1 })
  })

  it('is null for something that isn’t JSON', () => {
    expect(parseAnswer('Sure! Here are your insights')).toBeNull()
  })
})

describe('computeSignals at different sizes', () => {
  const notableOf = (p: ProjectNumbers) => computeSignals(p).filter(s => s.notable).map(s => s.what)
  // A drop of a third in the last 7 days, at `base` visitors a day.
  const dropAt = (base: number) => days.map((_, i) => (i >= 24 ? Math.round(base * 0.6) : base))

  it('says nothing at all for a project that was just connected (all zeros)', () => {
    expect(computeSignals(project({ visitors: flat(0), signups: flat(0) }))).toEqual([])
  })

  it('says nothing when a tool is connected but every day failed (all null)', () => {
    const nulls = days.map(() => null)
    expect(computeSignals(project({ visitors: nulls, signups: nulls }))).toEqual([])
  })

  it('ignores the same 40% drop on a tiny project and flags it on small, medium and large ones', () => {
    for (const [base, expected] of [
      [5, false],
      [300, true],
      [10_000, true],
      [300_000, true],
    ] as const) {
      const notable = notableOf(project({ visitors: dropAt(base), signups: flat(0) }))
      expect([base, notable.some(w => w.startsWith('Visitors, last 7 days'))]).toEqual([base, expected])
    }
  })

  it('flags revenue stopping even with no traffic tool connected', () => {
    const revenue = days.map((_, i) => (i >= 24 ? 0 : 500))
    const nulls = days.map(() => null)
    const notable = notableOf(project({ visitors: nulls, signups: nulls, revenue }))
    expect(notable.some(w => w.startsWith('Revenue, last 7 days'))).toBe(true)
  })

  it('still needs enough visits behind a bounce-rate swing', () => {
    const bounce = days.map((_, i) => (i >= 24 ? 80 : 40))
    expect(notableOf(project({ visitors: flat(3), bounce_rate: bounce })).some(w => w.startsWith('Bounce'))).toBe(false)
    expect(notableOf(project({ visitors: flat(400), bounce_rate: bounce })).some(w => w.startsWith('Bounce'))).toBe(true)
  })

  it('skips missing days instead of reading them as zeros', () => {
    // Yesterday failed to load: no "yesterday" comparison, no fake -100%.
    const visitors = days.map((_, i) => (i === 30 ? null : 400))
    const signals = computeSignals(project({ visitors }))
    expect(signals.some(s => s.what.startsWith('Visitors, yesterday'))).toBe(false)
    expect(signals.filter(s => s.notable)).toEqual([])
  })

  it('leaves out the sign-up rate when sign-ups aren’t tracked', () => {
    const signals = computeSignals(project({ signups: days.map(() => null) }))
    expect(signals.some(s => s.metric === 'conversion_rate')).toBe(false)
  })

  it('reads a partial month on pace, not as a drop', () => {
    const p = project()
    p.monthly = {
      labels: ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'],
      metrics: { visitors: [9000, 9000, 9000, 9300, 2400] },
      // The 9th at 06:00: 8.25 days done.
      currentMonthDaysElapsed: 8.25,
      currentMonthDays: 31,
    }
    const pace = computeSignals(p).find(s => s.what.includes('on pace'))!
    expect(pace.what).toContain('8.3 of 31 days')
    expect(pace.notable).toBe(false)
  })
})

describe('computeSituation', () => {
  it('names a business with visitors but no income', () => {
    expect(computeSituation(project({ revenue: flat(0) }))).toEqual([
      'No revenue in the last 30 days (12,000 visitors, 360 sign-ups).',
    ])
  })

  it('names sign-ups that never come, but only on real traffic', () => {
    expect(computeSituation(project({ signups: flat(0) }))).toEqual([
      'No sign-ups in the last 30 days, from 12,000 visitors.',
    ])
    expect(computeSituation(project({ visitors: flat(2), signups: flat(0) }))).toEqual([])
  })

  it('says nothing about a tool that isn’t connected', () => {
    expect(computeSituation(project())).toEqual([])
  })
})
