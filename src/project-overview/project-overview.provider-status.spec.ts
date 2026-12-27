// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { IntegrationReauthRequiredException } from '../common/integration-errors'
import { PosthogApiError } from '../posthog/posthog-api.client'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ProjectOverviewService } = require('./project-overview.service') as typeof import('./project-overview.service')

/**
 * The overview must tell "nothing connected" (provider: null) apart from
 * "connected, no data" (providerStatus: 'ok') and "connected, failing"
 * (providerStatus: needs_reauth / needs_setup / error).
 */
function makeService(opts: {
  provider: { type: 'google_analytics' | 'posthog'; connectionId: string } | null
  query?: jest.Mock
  gaToken?: jest.Mock
}) {
  const health = { markOk: jest.fn(), markFailure: jest.fn() }
  health.markFailure.mockImplementation(async (_id: string, err: unknown) =>
    err instanceof IntegrationReauthRequiredException || (err as { status?: number }).status === 401
      ? 'needs_reauth'
      : 'error',
  )
  const posthogCredentials = {
    getCredentials: jest.fn().mockResolvedValue({ apiKey: 'k', projectId: '1', host: 'https://us.posthog.com' }),
  }
  const ga = {
    ensureFreshToken: opts.gaToken ?? jest.fn().mockResolvedValue('t'),
    getPropertyId: jest.fn().mockResolvedValue('p1'),
  }
  const none = {} as never
  const svc = new ProjectOverviewService(
    none,
    none,
    none,
    none,
    posthogCredentials as never,
    { get: async () => ({}) } as never,
    ga as never,
    health as never,
    none,
    none,
  )
  jest
    .spyOn(svc as unknown as { pickTrafficProvider: () => Promise<unknown> }, 'pickTrafficProvider')
    .mockResolvedValue(opts.provider)
  if (opts.query) {
    jest.spyOn(globalThis, 'fetch').mockImplementation(opts.query)
  }
  return { svc, health }
}

afterEach(() => jest.restoreAllMocks())

describe('ProjectOverviewService provider status', () => {
  it('returns provider: null and no status when nothing is connected', async () => {
    const { svc } = makeService({ provider: null })
    await expect(svc.fetchSources('u', 'p', '2026-11-01', '2026-11-02')).resolves.toEqual({
      sources: [],
      provider: null,
    })
  })

  it("reports 'ok' for a working provider with no rows", async () => {
    const query = jest.fn().mockResolvedValue(new Response(JSON.stringify({ results: [] }), { status: 200 }))
    const { svc, health } = makeService({ provider: { type: 'posthog', connectionId: 'c1' }, query })
    const res = await svc.fetchPages('u', 'p', '2026-11-01', '2026-11-02')
    expect(res).toEqual({ pages: [], provider: 'posthog', providerStatus: 'ok', providerConnectionId: 'c1' })
    expect(health.markOk).toHaveBeenCalledWith('c1')
  })

  it('reports needs_reauth when PostHog rejects the key', async () => {
    const query = jest.fn().mockResolvedValue(new Response('{"detail":"bad key"}', { status: 401 }))
    const { svc, health } = makeService({ provider: { type: 'posthog', connectionId: 'c1' }, query })
    const res = await svc.fetchCountries('u', 'p', '2026-11-01', '2026-11-02')
    expect(res).toMatchObject({ countries: [], provider: 'posthog', providerStatus: 'needs_reauth', providerConnectionId: 'c1' })
    expect(health.markFailure.mock.calls[0][1]).toBeInstanceOf(PosthogApiError)
  })

  it('reports needs_reauth on the chart when the GA refresh token is dead', async () => {
    const gaToken = jest.fn().mockRejectedValue(new IntegrationReauthRequiredException('google_analytics', 'g1'))
    const { svc } = makeService({ provider: { type: 'google_analytics', connectionId: 'g1' }, gaToken })
    const res = await svc.fetchChart('u', 'p', '2026-11-01', '2026-11-01', 'daily', 'visitors', null)
    expect(res).toMatchObject({
      primaryUnavailable: true,
      trafficProvider: 'google_analytics',
      providerStatus: 'needs_reauth',
      providerConnectionId: 'g1',
    })
  })
})
