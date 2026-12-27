import type { PeriodFetchContext } from '../overview-types'
import { whyUnavailable } from './unavailable-reason'

const ctx = (over: Partial<PeriodFetchContext> = {}): PeriodFetchContext => ({
  userId: 'u',
  projectId: 'p',
  tz: 'UTC',
  provider: { type: 'google_analytics', connectionId: 'g1' },
  projectSettings: { projectId: 'p', conversionConnectionId: 'h1', conversionEvent: 'signed_up', keyTiles: null },
  trafficStatus: null,
  ...over,
})
const deps = (stripe: number) => ({
  scope: { resolveProjectConnections: jest.fn(async () => Array.from({ length: stripe }, (_, i) => ({ id: `s${i}` }))) },
}) as never
const noEvent = { projectId: 'p', conversionConnectionId: null, conversionEvent: null, keyTiles: null }

describe('whyUnavailable', () => {
  it('tells "connect Stripe" from "Stripe failed"', async () => {
    expect(await whyUnavailable(deps(0), ctx(), 'revenue')).toBe('not_connected')
    expect(await whyUnavailable(deps(1), ctx(), 'revenue')).toBe('failed')
  })

  it('asks for a signup event before anything else for conversions', async () => {
    expect(await whyUnavailable(deps(0), ctx({ projectSettings: noEvent, provider: null }), 'conversion_rate')).toBe('not_set_up')
    expect(await whyUnavailable(deps(0), ctx({ projectSettings: noEvent }), 'conversions')).toBe('not_set_up')
    // Conversions don't need the analytics tool.
    expect(await whyUnavailable(deps(0), ctx({ provider: null }), 'conversions')).toBe('failed')
    expect(await whyUnavailable(deps(0), ctx({ provider: null }), 'conversion_rate')).toBe('not_connected')
  })

  it('says when there is no analytics tool', async () => {
    for (const m of ['visitors', 'pageviews', 'bounce_rate', 'avg_session_sec'] as const) {
      expect(await whyUnavailable(deps(0), ctx({ provider: null }), m)).toBe('not_connected')
    }
  })

  it("says when PostHog doesn't have it", async () => {
    const posthog = ctx({ provider: { type: 'posthog', connectionId: 'h1' } })
    expect(await whyUnavailable(deps(0), posthog, 'bounce_rate')).toBe('not_supported')
    expect(await whyUnavailable(deps(0), posthog, 'avg_session_sec')).toBe('failed')
    expect(await whyUnavailable(deps(0), posthog, 'avg_session_sec', true)).toBe('not_supported')
    expect(await whyUnavailable(deps(0), ctx(), 'bounce_rate')).toBe('failed')
  })
})
