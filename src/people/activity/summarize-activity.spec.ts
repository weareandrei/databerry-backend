import type { LivePosthogEvent } from '../live/posthog-live-events'
import { mergeVisits, summarizeActivity, VISIT_EVENT_KEY, type VisitStep } from './summarize-activity'

let n = 0
function ev(
  eventKey: string,
  at: string,
  extra: Partial<LivePosthogEvent> & { path?: string } = {},
): LivePosthogEvent {
  const { path, ...rest } = extra
  return {
    id: `e${++n}`,
    distinctId: 'd1',
    eventKey,
    label: eventKey,
    occurredAt: `2026-12-01T${at}:00.000Z`,
    properties: path ? { path } : {},
    ...rest,
  }
}

describe('summarizeActivity', () => {
  it('packs a session’s page views into one visit, with stays from page leaves', () => {
    const rows = summarizeActivity([
      ev('$pageview', '10:00', { sessionId: 's1', path: '/' }),
      ev('$pageview', '10:01', { sessionId: 's1', path: '/' }), // reload
      ev('$pageview', '10:02', { sessionId: 's1', path: '/pricing' }),
      ev('$pageleave', '10:05', { sessionId: 's1', path: '/pricing' }),
    ])
    expect(rows).toHaveLength(1)
    const [visit] = rows
    expect(visit).toMatchObject({
      activityKey: 'visit:s1',
      kind: 'visit',
      eventKey: VISIT_EVENT_KEY,
      occurredAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T10:05:00.000Z',
    })
    const steps = visit.properties.steps as VisitStep[]
    expect(steps.map(s => s.path)).toEqual(['/', '/pricing'])
    expect(steps[1].durationMs).toBe(3 * 60 * 1000)
    expect(visit.properties.pageCount).toBe(2)
  })

  it('keeps custom events as their own rows, newest first, with their session', () => {
    const rows = summarizeActivity([
      ev('$pageview', '10:00', { sessionId: 's1', path: '/' }),
      ev('signed_up', '10:03', { sessionId: 's1' }),
    ])
    expect(rows.map(r => r.kind)).toEqual(['event', 'visit'])
    expect(rows[0]).toMatchObject({ eventKey: 'signed_up', properties: { sessionId: 's1' } })
  })

  it('splits page views without a session on a 30-minute gap', () => {
    const rows = summarizeActivity([
      ev('$pageview', '10:00', { path: '/' }),
      ev('$pageview', '10:20', { path: '/a' }),
      ev('$pageview', '11:30', { path: '/b' }),
    ])
    expect(rows.filter(r => r.kind === 'visit')).toHaveLength(2)
  })
})

describe('mergeVisits', () => {
  it('keeps the pages of both reads and the widest span', () => {
    const [early] = summarizeActivity([
      ev('$pageview', '10:00', { sessionId: 's1', path: '/' }),
      ev('$pageview', '10:02', { sessionId: 's1', path: '/a' }),
    ])
    const [late] = summarizeActivity([
      ev('$pageview', '10:02', { sessionId: 's1', path: '/a' }),
      ev('$pageview', '10:10', { sessionId: 's1', path: '/b' }),
    ])
    const merged = mergeVisits(early, late)
    expect((merged.properties.steps as VisitStep[]).map(s => s.path)).toEqual(['/', '/a', '/b'])
    expect(merged.properties.pageCount).toBe(3)
    expect(merged.occurredAt).toBe('2026-12-01T10:00:00.000Z')
    expect(merged.endedAt).toBe('2026-12-01T10:10:00.000Z')
  })
})

describe('summarizeActivity at scale', () => {
  it('packs a 50,000-page-view session (a bot, a scraper) into one capped visit, quickly', () => {
    const start = Date.parse('2026-12-01T00:00:00Z')
    const events: LivePosthogEvent[] = Array.from({ length: 50_000 }, (_, i) => ({
      id: `big${i}`,
      distinctId: 'bot',
      eventKey: '$pageview',
      label: 'Pageview',
      occurredAt: new Date(start + i * 1000).toISOString(),
      properties: { path: `/p/${i}` },
      sessionId: 's-bot',
    }))
    const t = Date.now()
    const rows = summarizeActivity(events)
    expect(Date.now() - t).toBeLessThan(2000)
    expect(rows).toHaveLength(1)
    expect(rows[0].properties.pageCount).toBe(50_000)
    expect((rows[0].properties.steps as VisitStep[]).length).toBe(100)
  })
})
