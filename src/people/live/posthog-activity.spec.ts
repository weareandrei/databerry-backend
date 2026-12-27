import { attach, isTimelineEvent, prettifyEventName, toIsoUtc } from './posthog-live-events'

const event = (distinctId: string, id = distinctId) => ({
  id,
  distinctId,
  eventKey: '$pageview',
  label: 'Page view',
  occurredAt: '2026-12-01T10:00:00.000Z',
  properties: { path: '/pricing' },
})

describe('attach', () => {
  it('labels events with their person and drops unknown visitors', () => {
    const out = attach(
      [event('a'), event('ghost'), event('b')],
      new Map([
        ['a', 'p1'],
        ['b', 'p2'],
      ]),
      'c1',
    )
    expect(out.map(e => [e.id, e.personId, e.connectionId])).toEqual([
      ['a', 'p1', 'c1'],
      ['b', 'p2', 'c1'],
    ])
  })
})

describe('PostHog event helpers', () => {
  it.each([
    ['$pageview', true],
    ['$pageleave', true],
    ['signed_up', true],
    ['$autocapture', false],
    ['$web_vitals', false],
  ])('isTimelineEvent(%s) → %s', (key, keep) => {
    expect(isTimelineEvent(key)).toBe(keep)
  })

  it('reads zoneless PostHog timestamps as UTC', () => {
    expect(toIsoUtc('2026-06-15 10:30:00')).toBe('2026-06-15T10:30:00.000Z')
    expect(toIsoUtc('nonsense')).toBeNull()
  })

  it('names events for people', () => {
    expect(prettifyEventName('$pageview')).toBe('Page view')
    expect(prettifyEventName('signed_up')).toBe('Signed up')
  })
})

describe('fetchPosthogEventsInRange', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fetchPosthogEventsInRange } = require('./posthog-live-events') as typeof import('./posthog-live-events')

  it('reads each event\'s $session_id, so visits can be grouped by session', async () => {
    const queryHogql = jest.fn().mockResolvedValue({
      results: [
        ['did1', 'u1', '$pageview', '2026-12-01 10:00:00', '/pricing', 'https://x.io/pricing', null, null, 'sess-1'],
        ['did1', 'u2', 'signed_up', '2026-12-01 10:01:00', null, null, null, null, null],
      ],
    })
    const out = await fetchPosthogEventsInRange(
      { queryHogql } as never,
      'conn-session-test',
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-02T00:00:00Z'),
      10,
    )
    expect(queryHogql.mock.calls[0][0]).toContain('properties.$session_id FROM events')
    expect(out[0]).toMatchObject({ id: 'u1', sessionId: 'sess-1', properties: { path: '/pricing' } })
    expect(out[1].sessionId).toBeUndefined()
  })
})
