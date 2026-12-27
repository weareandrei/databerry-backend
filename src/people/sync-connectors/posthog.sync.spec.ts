// Imports reach the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { safeFetch } from '../../common/safe-outbound-url'
import { PeopleSyncStatus } from '../sync-status'
import { serializePersonsCursor } from './posthog-persons-cursor'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PosthogSync } = require('./posthog.sync') as typeof import('./posthog.sync')

jest.mock('../../common/safe-outbound-url', () => ({
  POSTHOG_CLOUD_HOSTS: ['us.posthog.com'],
  safeFetch: jest.fn(),
}))

const mockFetch = safeFetch as jest.MockedFunction<typeof safeFetch>
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const HOST = 'https://us.posthog.com'

const person = (n: number, extra: Record<string, unknown> = {}) => ({
  id: n,
  distinct_ids: [`did-${n}`],
  properties: {},
  created_at: '2026-01-01T00:00:00Z',
  ...extra,
})

function makeSync(opts: { cursor?: string | null; lastSyncedAt?: string | null } = {}) {
  const repo = {
    findSyncCursor: jest.fn().mockResolvedValue({ data: { cursor: opts.cursor ?? null }, error: null }),
    findLastSyncedAt: jest
      .fn()
      .mockResolvedValue({ data: { last_synced_at: opts.lastSyncedAt ?? null }, error: null }),
    upsertSyncState: jest.fn().mockResolvedValue({ error: null }),
  }
  const matching = { upsertPerson: jest.fn().mockResolvedValue(undefined) }
  const activity = { refresh: jest.fn().mockResolvedValue(undefined) }
  const creds = {
    getCredentials: jest.fn().mockResolvedValue({ apiKey: 'phx_k', projectId: '7', host: HOST }),
  }
  const sync = new PosthogSync(creds as never, repo as never, matching as never, activity as never)
  return { sync, repo, matching, activity }
}

/** Route PostHog calls: HogQL (last-seen) vs persons pages. */
function route(persons: (url: string) => Response, lastSeen: () => Response = () => json(200, { results: [] })) {
  mockFetch.mockImplementation(async url => (String(url).endsWith('/query/') ? lastSeen() : persons(String(url))))
}

const savedState = (repo: ReturnType<typeof makeSync>['repo']) =>
  repo.upsertSyncState.mock.calls[0][0] as Record<string, unknown>

beforeEach(() => mockFetch.mockReset())

describe('PosthogSync', () => {
  it('empty project: finishes, nothing stored, status initialized', async () => {
    route(() => json(200, { results: [], next: null }))
    const { sync, repo, matching } = makeSync()
    await expect(sync.sync('c1', 'p1', 'u1')).resolves.toEqual({ processed: 0 })
    expect(matching.upsertPerson).not.toHaveBeenCalled()
    expect(savedState(repo)).toMatchObject({ last_status: PeopleSyncStatus.Initialized, cursor: null })
  })

  it('small project: one page, last seen from activity (not first seen), status initialized', async () => {
    route(
      () => json(200, { results: [person(1, { properties: { email: 'a@x.io' } }), person(2)], next: null }),
      () => json(200, { results: [['did-1', '2026-12-20 09:00:00']] }),
    )
    const { sync, repo, matching } = makeSync()
    await expect(sync.sync('c1', 'p1', 'u1')).resolves.toEqual({ processed: 2 })
    const [first, second] = matching.upsertPerson.mock.calls.map(c => c[2])
    expect(first).toMatchObject({ email: 'a@x.io', lastSeenAt: '2026-12-20T09:00:00.000Z' })
    expect(second).toMatchObject({ email: null, lastSeenAt: '2026-01-01T00:00:00Z' })
    expect(savedState(repo).last_status).toBe(PeopleSyncStatus.Initialized)
  })

  it('stores only what it needs: identifiers, email, name, country, first source, last seen', async () => {
    route(() =>
      json(200, {
        results: [
          person(1, {
            properties: {
              email: 'a@x.io',
              name: 'A',
              $geoip_country_code: 'DE',
              $initial_current_url: 'https://x.io/?ref=producthunt',
              $ip: '1.2.3.4',
              phone: '+49 123',
            },
          }),
        ],
        next: null,
      }),
    )
    const { sync, matching } = makeSync()
    await sync.sync('c1', 'p1', 'u1')
    const observed = matching.upsertPerson.mock.calls[0][2]
    expect(Object.keys(observed).sort()).toEqual(
      ['country', 'displayName', 'email', 'identifiers', 'initialSource', 'lastSeenAt'].sort(),
    )
    expect(observed).toMatchObject({ country: 'DE', initialSource: 'producthunt' })
    expect(JSON.stringify(observed)).not.toContain('1.2.3.4')
  })

  it('skips a person with nothing to match on', async () => {
    route(() => json(200, { results: [{ id: 9, distinct_ids: [], properties: {} }], next: null }))
    const { sync, matching } = makeSync()
    await sync.sync('c1', 'p1', 'u1')
    expect(matching.upsertPerson).not.toHaveBeenCalled()
  })

  it('large project: stops after 100 pages (10k persons), saves where it stopped, status backfilling', async () => {
    let page = 0
    route(() => {
      page++
      return json(200, {
        results: Array.from({ length: 100 }, (_, i) => person(page * 1000 + i)),
        next: `${HOST}/api/projects/7/persons/?limit=100&offset=${page * 100}`,
      })
    })
    const { sync, repo } = makeSync()
    await expect(sync.sync('c1', 'p1', 'u1')).resolves.toEqual({ processed: 10000 })
    expect(page).toBe(100)
    const state = savedState(repo)
    expect(state.last_status).toBe(PeopleSyncStatus.Backfilling)
    expect(JSON.parse(String(state.cursor))).toEqual({
      v: 1,
      projectId: 'p1',
      next: '/api/projects/7/persons/?limit=100&offset=10000',
    })
  })

  it('resumes from the saved cursor on the configured host, and finishes', async () => {
    const cursor = serializePersonsCursor('https://elsewhere.example/api/projects/7/persons/?offset=10000', 'p1')
    route(() => json(200, { results: [person(1)], next: null }))
    const { sync, repo } = makeSync({ cursor, lastSyncedAt: '2026-12-20T00:00:00Z' })
    await sync.sync('c1', 'p1', 'u1')
    const personsCall = mockFetch.mock.calls.find(([u]) => String(u).includes('/persons/'))!
    expect(personsCall[0]).toBe(`${HOST}/api/projects/7/persons/?offset=10000`)
    // Mid-scan, last seen looks back a full year rather than since the last run.
    const lastSeenCall = mockFetch.mock.calls.find(([u]) => String(u).endsWith('/query/'))!
    expect(JSON.parse(String(lastSeenCall[1]!.body)).query.query).toContain('INTERVAL 365 DAY')
    expect(savedState(repo)).toMatchObject({ last_status: PeopleSyncStatus.Initialized, cursor: null })
  })

  it('a stale cursor restarts the scan once instead of failing', async () => {
    const cursor = serializePersonsCursor('/api/projects/7/persons/?cursor=expired', 'p1')
    route(url =>
      url.includes('cursor=expired') ? json(400, { detail: 'Invalid cursor' }) : json(200, { results: [person(1)], next: null }),
    )
    const { sync } = makeSync({ cursor })
    await expect(sync.sync('c1', 'p1', 'u1')).resolves.toEqual({ processed: 1 })
  })

  it('after a finished scan, last seen is incremental (since the last sync)', async () => {
    route(() => json(200, { results: [], next: null }))
    const { sync } = makeSync({ lastSyncedAt: '2026-12-20T00:00:00Z' })
    await sync.sync('c1', 'p1', 'u1')
    const lastSeenCall = mockFetch.mock.calls.find(([u]) => String(u).endsWith('/query/'))!
    const body = JSON.parse(String(lastSeenCall[1]!.body)).query
    expect(body.query).toContain('fromUnixTimestamp({sinceUnix})')
    expect(body.values.sinceUnix).toBe(Date.parse('2026-12-20T00:00:00Z') / 1000 - 3600)
  })

  it('a key without person:read fails the sync (recorded by the caller), not a hollow success', async () => {
    route(() => json(403, { detail: "API key missing required scope 'person:read'" }))
    const { sync, repo } = makeSync()
    await expect(sync.sync('c1', 'p1', 'u1')).rejects.toMatchObject({ reason: 'missing_permission' })
    expect(repo.upsertSyncState).not.toHaveBeenCalled()
  })

  it('missing query:read only loses "last seen" (falls back to first seen); people still sync', async () => {
    route(
      () => json(200, { results: [person(1)], next: null }),
      () => json(403, { detail: "API key missing required scope 'query:read'" }),
    )
    const { sync, matching } = makeSync()
    await expect(sync.sync('c1', 'p1', 'u1')).resolves.toEqual({ processed: 1 })
    expect(matching.upsertPerson.mock.calls[0][2].lastSeenAt).toBe('2026-01-01T00:00:00Z')
  })

  it('every person failing to store is a systemic error, not "0 people"', async () => {
    route(() => json(200, { results: [person(1), person(2)], next: null }))
    const { sync, matching } = makeSync()
    matching.upsertPerson.mockRejectedValue(new Error('relation "people" does not exist'))
    await expect(sync.sync('c1', 'p1', 'u1')).rejects.toThrow(/No PostHog persons could be synced/)
  })
})
