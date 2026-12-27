import {
  addDays,
  buildImpactPrompt,
  impactWindows,
  metricChanges,
  pctChange,
  sourceShifts,
  todayIn,
  type WindowNumbers,
} from './decision-impact'

const win = (over: Partial<WindowNumbers>): WindowNumbers => ({
  from: '2026-11-01',
  to: '2026-11-10',
  visitors: 100,
  revenue: 50,
  conversions: null,
  sources: [],
  ...over,
})

describe('impactWindows', () => {
  it('compares equal windows, leaving today out', () => {
    expect(impactWindows('2026-12-08', '2026-12-18')).toEqual({
      days: 10,
      after: { from: '2026-12-08', to: '2026-12-17' },
      before: { from: '2026-11-28', to: '2026-12-07' },
    })
  })

  it('caps each side at 28 days', () => {
    const w = impactWindows('2026-01-01', '2026-12-18')
    expect(w.days).toBe(28)
    expect(w.after).toEqual({ from: '2026-01-01', to: '2026-01-28' })
    expect(w.before).toEqual({ from: '2025-12-04', to: '2025-12-31' })
  })

  it('has no days after a decision made today or later', () => {
    expect(impactWindows('2026-12-18', '2026-12-18').days).toBe(0)
    expect(impactWindows('2026-12-25', '2026-12-18').days).toBe(0)
  })
})

describe('helpers', () => {
  it('adds days across months and years', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
  })

  it('reads today in the given timezone', () => {
    const late = new Date('2026-12-18T23:30:00Z')
    expect(todayIn('UTC', late)).toBe('2026-12-18')
    expect(todayIn('Asia/Tokyo', late)).toBe('2026-12-19')
    expect(todayIn('Not/AZone', late)).toBe('2026-12-18')
  })

  it.each([
    [100, 150, 50],
    [200, 150, -25],
    [0, 0, 0],
    [0, 5, null],
  ])('pctChange(%d, %d) → %p', (b, a, pct) => {
    expect(pctChange(b, a)).toBe(pct)
  })
})

describe('metricChanges', () => {
  it('skips metrics missing on either side', () => {
    const changes = metricChanges(
      win({ visitors: 100, revenue: null }),
      win({ visitors: 130, revenue: 80 }),
    )
    expect(changes).toEqual([{ metric: 'visitors', before: 100, after: 130, changePct: 30 }])
  })
})

describe('sourceShifts', () => {
  it('lists the biggest moves first, including new and lost sources', () => {
    const shifts = sourceShifts(
      win({
        sources: [
          { source: 'google', label: 'Google', visitors: 80 },
          { source: 'direct', label: 'Direct', visitors: 20 },
        ],
      }),
      win({
        sources: [
          { source: 'facebook', label: 'Facebook', visitors: 90 },
          { source: 'google', label: 'Google', visitors: 30 },
          { source: 'direct', label: 'Direct', visitors: 20 },
        ],
      }),
    )
    expect(shifts.map(s => [s.label, s.before, s.after])).toEqual([
      ['Facebook', 0, 90],
      ['Google', 80, 30],
    ])
  })
})

describe('buildImpactPrompt', () => {
  it('carries the decision, the numbers and overlapping decisions', () => {
    const prompt = buildImpactPrompt(
      { title: 'Switched to Facebook Ads', note: 'Paused Google', happenedOn: '2026-12-08' },
      {
        days: 10,
        before: win({ from: '2026-11-28', to: '2026-12-07' }),
        after: win({ from: '2026-12-08', to: '2026-12-17' }),
        changes: [{ metric: 'visitors', before: 100, after: 150, changePct: 50 }],
        sourceShifts: [{ source: 'facebook', label: 'Facebook', before: 0, after: 60, change: 60 }],
        overlapping: [{ title: 'New pricing', happenedOn: '2026-12-10' }],
      },
    )
    expect(prompt).toContain('"Switched to Facebook Ads" on 2026-12-08')
    expect(prompt).toContain('Paused Google')
    expect(prompt).toContain('visitors: 100 → 150 (+50%)')
    expect(prompt).toContain('Facebook: 0 → 60')
    expect(prompt).toContain('2026-12-10: "New pricing"')
  })
})
