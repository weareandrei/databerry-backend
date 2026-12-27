import { changePercent, MAX_INSIGHTS, pickInsights, type InsightRange, type ProjectFacts } from './pick-insights'

const range: InsightRange = { days: 7, running: false, errorPeriod: 'in the last 7 days' }
const acme = (facts: Partial<ProjectFacts>): ProjectFacts => ({
  projectId: 'p1',
  name: 'acme.app',
  ...facts,
})
const revenue = (now: number, was: number, payments = 50) => ({ now, was, payments, currency: 'usd' })

describe('pickInsights', () => {
  it('reports whichever of revenue and visitors moved more', () => {
    expect(
      pickInsights([acme({ revenue: revenue(19954, 17711), visitors: { now: 1050, was: 1000 } })], range),
    ).toEqual([
      {
        id: 'p1-revenue',
        projectId: 'p1',
        kind: 'revenue',
        direction: 'up',
        title: 'acme.app revenue is up 12.7%',
        detail: '$19,954, was $17,711',
        question: 'Why is acme.app revenue up 12.7%?',
      },
    ])
  })

  it('describes a fall in visitors', () => {
    expect(pickInsights([acme({ visitors: { now: 500, was: 1000 } })], range)[0]).toMatchObject({
      kind: 'source',
      direction: 'down',
      title: 'acme.app visitors are down 50%',
      detail: '500, was 1,000',
      question: 'Why are acme.app visitors down 50%?',
    })
  })

  it('ignores small numbers', () => {
    expect(
      pickInsights(
        [
          acme({
            revenue: revenue(90, 30, 4),
            visitors: { now: 60, was: 20 },
            sources: [{ source: 'x', label: 'X', now: 400, was: 3 }],
            campaigns: [{ key: 'a', name: 'A', spend: 20, revenue: 0, currency: 'usd' }],
            errors: [{ id: 'e', count: 3, level: 'error' }],
          }),
        ],
        range,
      ),
    ).toEqual([])
  })

  it('ignores a fall that the unfinished day explains', () => {
    const behind = [acme({ visitors: { now: 870, was: 1000 } })]
    expect(pickInsights(behind, { ...range, running: true })).toEqual([])
    expect(pickInsights(behind, range)).toHaveLength(1)
    const fell = [acme({ visitors: { now: 600, was: 1000 } })]
    expect(pickInsights(fell, { ...range, running: true })).toHaveLength(1)
    // Half of today against the whole of yesterday.
    expect(pickInsights(fell, { ...range, days: 1, running: true })).toEqual([])
  })

  it('puts big moves first, then source, ads and error, and stops at the limit', () => {
    const projects = [
      acme({
        visitors: { now: 1020, was: 1000 },
        sources: [
          { source: 'reddit', label: 'Reddit', now: 2339, was: 1776 },
          { source: 'unset', label: 'Other', now: 900, was: 100 },
        ],
        campaigns: [
          { key: 'a', name: 'Competitor names', spend: 510, revenue: 290, currency: 'USD' },
          { key: 'b', name: 'Brand', spend: 400, revenue: 900, currency: 'USD' },
          { key: 'c', name: 'No payments known', spend: 900, revenue: null, currency: 'USD' },
        ],
        errors: [
          { id: 'w', count: 9000, level: 'warning' },
          { id: 'e', count: 2841, level: 'error' },
        ],
      }),
      { projectId: 'p2', name: 'side.io', revenue: revenue(200, 100) },
    ]
    const insights = pickInsights(projects, range)
    expect(insights).toHaveLength(MAX_INSIGHTS)
    expect(insights.map(i => i.id)).toEqual([
      'p2-revenue',
      'p1-source-reddit',
      'p1-campaign-a',
      'p1-error-e',
    ])
    expect(insights.slice(1).map(i => [i.title, i.detail])).toEqual([
      ['Reddit traffic to acme.app is up 31.7%', '2,339 visitors, was 1,776'],
      ['“Competitor names” ads lose money', '$510 spent, $290 back'],
      ['An error keeps hitting acme.app', '2,841 times in the last 7 days'],
    ])
  })
})

describe('pickInsights at different sizes', () => {
  it('says nothing for a project that was just connected', () => {
    expect(pickInsights([], range)).toEqual([])
    expect(
      pickInsights([acme({ visitors: { now: 0, was: 0 }, revenue: revenue(0, 0, 0), sources: [], campaigns: [], errors: [] })], range),
    ).toEqual([])
  })

  it('says nothing about a few visitors tripling', () => {
    expect(pickInsights([acme({ visitors: { now: 9, was: 3 } })], range)).toEqual([])
    // Nor when traffic starts from nothing: there's no percentage of zero.
    expect(pickInsights([acme({ visitors: { now: 5000, was: 0 } })], range)).toEqual([])
  })

  it('speaks up at hundreds a day', () => {
    expect(pickInsights([acme({ visitors: { now: 700, was: 500 } })], range)[0].title).toBe(
      'acme.app visitors are up 40%',
    )
  })

  it('writes big numbers out in full', () => {
    const [insight] = pickInsights(
      [acme({ visitors: { now: 2_345_678, was: 1_234_567 }, revenue: revenue(1_234_567.89, 1_000_000, 100_000) })],
      range,
    )
    expect(insight).toMatchObject({ title: 'acme.app visitors are up 90%', detail: '2,345,678, was 1,234,567' })
    const [money] = pickInsights([acme({ revenue: revenue(1_234_567.89, 1_000_000, 100_000) })], range)
    expect(money.detail).toBe('$1,234,568, was $1,000,000')
  })

  it('reports a source that dried up', () => {
    const [insight] = pickInsights([acme({ sources: [{ source: 'reddit', label: 'Reddit', now: 0, was: 300 }] })], range)
    expect(insight.title).toBe('Reddit traffic to acme.app is down 100%')
  })

  it('names money in its own currency', () => {
    const [insight] = pickInsights([acme({ revenue: { now: 300_000, was: 200_000, payments: 40, currency: 'jpy' } })], range)
    expect(insight.detail).toBe('¥300,000, was ¥200,000')
  })
})

describe('changePercent', () => {
  it('is null with nothing (or less) before, and never NaN or Infinity', () => {
    expect(changePercent({ now: 5, was: 0 })).toBeNull()
    expect(changePercent({ now: 0, was: 0 })).toBeNull()
    // Refunds can push a stretch below zero.
    expect(changePercent({ now: 10, was: -5 })).toBeNull()
    expect(changePercent({ now: 0, was: 7 })).toBe(-100)
    expect(changePercent({ now: 1, was: 3 })).toBe(-66.7)
  })
})
