// The GA OAuth types pull in the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { classifyConnectionError } from '../../connections/connection-health'
/* eslint-disable @typescript-eslint/no-require-imports */
const { fetchSourcesPanel, fetchPagesPanel, fetchUsersPanel } =
  require('./traffic-panels') as typeof import('./traffic-panels')
const { fetchVisitorsByPeriod } =
  require('./visitors-by-period') as typeof import('./visitors-by-period')
/* eslint-enable @typescript-eslint/no-require-imports */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const row = (dims: string[], metrics: (string | number)[]) => ({
  dimensionValues: dims.map(value => ({ value })),
  metricValues: metrics.map(value => ({ value: String(value) })),
})

function setup(answer: (body: Record<string, any>) => Response) {
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (_u: unknown, init?: RequestInit) =>
    answer(JSON.parse(String(init?.body ?? '{}')))) as never)
  const health = {
    markOk: jest.fn().mockResolvedValue(undefined),
    markFailure: jest.fn(async (_id: string, err: unknown) => classifyConnectionError(err)),
  }
  const deps = {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    health,
    gaOAuthService: {
      ensureFreshToken: jest.fn().mockResolvedValue('t'),
      getPropertyId: jest.fn().mockResolvedValue('p1'),
    },
  }
  return { deps: deps as never, health }
}

const GA = { type: 'google_analytics' as const, connectionId: 'ga' }

afterEach(() => jest.restoreAllMocks())

describe('GA traffic panels', () => {
  it('sources: (direct)/(none) group as Direct, (not set) as one Other row', async () => {
    const { deps } = setup(() =>
      json({
        rows: [
          row(['(direct)'], [5]),
          row(['(none)'], [3]),
          row(['(not set)'], [1]),
          row(['google'], [4]),
          row(['tinylaunch.com'], [2]),
        ],
      }),
    )
    const res = await fetchSourcesPanel(deps, GA, '2026-12-01', '2026-12-02', 10, 'UTC')
    expect(res.sources.map(s => [s.source, s.visitors])).toEqual([
      ['direct', 8],
      ['google', 4],
      ['other:tinylaunch.com', 2],
      ['unset', 1],
    ])
    expect(res.providerStatus).toBe('ok')
  })

  it('sources: asks GA for the whole range at once, so a returning user counts once, not once a day', async () => {
    const bodies: Record<string, any>[] = []
    const { deps } = setup(body => {
      bodies.push(body)
      return json({ rows: [row(['google'], [4])] })
    })
    await fetchSourcesPanel(deps, GA, '2026-12-01', '2026-12-31', 10, 'UTC')
    expect(bodies[0].dimensions).toEqual([{ name: 'sessionSource' }])
    expect(bodies[0].metrics).toEqual([{ name: 'totalUsers' }])
  })

  it('an empty property: empty lists with status ok (just connected, no data yet)', async () => {
    const { deps } = setup(() => json({}))
    const res = await fetchSourcesPanel(deps, GA, '2026-12-01', '2026-12-02', 10, 'UTC')
    expect(res).toMatchObject({ sources: [], providerStatus: 'ok' })
    const pages = await fetchPagesPanel(deps, GA, '2026-12-01', '2026-12-02', 10, 'UTC')
    expect(pages).toMatchObject({ pages: [], providerStatus: 'ok' })
  })

  it('a property that was removed: needs_setup on the response, not an empty "ok"', async () => {
    const { deps, health } = setup(() =>
      json({ error: { message: 'User does not have sufficient permissions for this property.' } }, 403),
    )
    const res = await fetchPagesPanel(deps, GA, '2026-12-01', '2026-12-02', 10, 'UTC')
    expect(res).toMatchObject({ pages: [], providerStatus: 'needs_setup', providerConnectionId: 'ga' })
    expect(health.markFailure).toHaveBeenCalled()
  })

  it('quota exhausted: status error (try later), not needs_reauth', async () => {
    const { deps } = setup(() => json({ error: { status: 'RESOURCE_EXHAUSTED' } }, 429))
    const res = await fetchSourcesPanel(deps, GA, '2026-12-01', '2026-12-02', 10, 'UTC')
    expect(res.providerStatus).toBe('error')
  })

  it('users tab is not served from GA and says so', async () => {
    const { deps } = setup(() => json({}))
    const res = await fetchUsersPanel(deps, GA, '2026-12-01', '2026-12-02', 10, 'UTC')
    expect(res).toEqual({ users: [], provider: 'google_analytics', providerConnectionId: 'ga' })
  })

  it('visitors by day fill days GA has no row for with 0, in order', async () => {
    const { deps } = setup(() => json({ rows: [row(['20261203'], [7]), row(['20261201'], [2])] }))
    const days = ['2026-12-01', '2026-12-02', '2026-12-03'].map(d => ({ from: d, to: d, label: d }))
    await expect(fetchVisitorsByPeriod(deps, GA, days as never, 'UTC')).resolves.toEqual([2, 0, 7])
  })

  it('visitors by period: a failed call is null (unknown), not zeros', async () => {
    const { deps } = setup(() => json({}, 500))
    const days = [{ from: '2026-12-01', to: '2026-12-07', label: 'w' }]
    await expect(fetchVisitorsByPeriod(deps, GA, days as never, 'UTC')).resolves.toBeNull()
  })
})
