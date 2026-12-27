// Imports reach the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import type { OverviewDeps } from '../provider-call'
import { classifyConnectionError } from '../../connections/connection-health'
import { safeFetch } from '../../common/safe-outbound-url'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { fetchSourcesPanel, fetchUsersPanel } = require('./traffic-panels') as typeof import('./traffic-panels')

jest.mock('../../common/safe-outbound-url', () => ({
  POSTHOG_CLOUD_HOSTS: ['us.posthog.com'],
  safeFetch: jest.fn(),
}))

const mockFetch = safeFetch as jest.MockedFunction<typeof safeFetch>
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const provider = { type: 'posthog' as const, connectionId: 'c1' }

function deps(credentials: unknown = { apiKey: 'phx_k', projectId: '1', host: 'https://us.posthog.com' }) {
  const health = {
    markOk: jest.fn(),
    markFailure: jest.fn(async (_id: string, err: unknown) => classifyConnectionError(err)),
  }
  const d = {
    logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn(), debug: jest.fn() },
    health,
    posthogCredentialsService: { getCredentials: jest.fn().mockResolvedValue(credentials) },
  } as unknown as OverviewDeps
  return { d, health }
}

const sentQuery = () => JSON.parse(String(mockFetch.mock.calls[0][1]!.body)).query.query as string

beforeEach(() => mockFetch.mockReset())

describe('Sources panel (PostHog)', () => {
  it('uses one range-wide unique count per source, so a returning visitor counts once', async () => {
    // One person who came on 5 days via Google: the range query says 1.
    mockFetch.mockResolvedValue(json(200, { results: [['google.com', 1], ['', 2]] }))
    const { d } = deps()
    const res = await fetchSourcesPanel(d, provider, '2026-12-01', '2026-12-05', 10, 'UTC')
    expect(sentQuery()).not.toContain('bucket')
    expect(res.providerStatus).toBe('ok')
    const google = res.sources.find(s => s.source === 'google')
    expect(google?.visitors).toBe(1)
    expect(res.sources.reduce((a, s) => a + s.share, 0)).toBeCloseTo(1)
  })

  it('a just-connected project with no pageviews: empty list, status ok (a real zero)', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [] }))
    const { d } = deps()
    await expect(fetchSourcesPanel(d, provider, '2026-12-01', '2026-12-05', 10, 'UTC')).resolves.toEqual({
      sources: [],
      provider: 'posthog',
      providerStatus: 'ok',
      providerConnectionId: 'c1',
    })
  })

  it.each([
    [401, { detail: 'Invalid personal API key.' }, 'needs_reauth'],
    [403, { detail: "API key missing required scope 'query:read'" }, 'needs_reauth'],
    [404, { detail: 'Not found.' }, 'needs_setup'],
    [500, { detail: 'boom' }, 'error'],
  ])('PostHog %i → empty list WITH providerStatus %s, never a bare zero', async (status, body, expected) => {
    mockFetch.mockResolvedValue(json(status, body))
    const { d, health } = deps()
    const res = await fetchSourcesPanel(d, provider, '2026-12-01', '2026-12-05', 10, 'UTC')
    expect(res).toMatchObject({ sources: [], providerStatus: expected })
    expect(health.markFailure).toHaveBeenCalled()
  })

  it('missing credentials row → error status, no PostHog call', async () => {
    const { d } = deps(null)
    const res = await fetchUsersPanel(d, provider, '2026-12-01', '2026-12-05', 10, 'UTC')
    expect(res).toMatchObject({ users: [], providerStatus: 'error' })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
