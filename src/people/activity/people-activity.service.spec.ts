const fetchSince = jest.fn()
jest.mock('../live/posthog-live-events', () => ({
  fetchPosthogEventsForIdsSince: (...args: unknown[]) => fetchSince(...args),
}))
jest.mock('../../common/cron-lock.service', () => ({ CronLockService: class {} }))
jest.mock('../../posthog/posthog-api.client', () => ({ PosthogApiClient: class {} }))

import { PeopleActivityService } from './people-activity.service'

const ok = <T>(data: T) => Promise.resolve({ data, error: null })
const NOW = Date.parse('2026-12-09T12:00:00Z')

/** `n` identified people, each with one PostHog distinct id on `conn`. */
function people(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `person-${i}`,
    primary_email: `p${i}@x.com`,
    people_identifiers: [{ source: 'posthog', external_id: `did-${i}`, connection_id: 'conn' }],
  }))
}

function make(all: ReturnType<typeof people>, states: Record<string, string> = {}) {
  const saved: { person_id: string; synced_until: string }[] = []
  const repo = {
    findRecentPeople: jest.fn((_u, _p, _s, from: number, to: number) =>
      ok(all.slice(from, to + 1)),
    ),
    findStates: jest.fn((_c, ids: string[]) =>
      ok(
        ids
          .filter(id => states[id])
          .map(id => ({
            person_id: id,
            connection_id: 'conn',
            user_id: 'u',
            history_from: '2026-06-01T00:00:00Z',
            synced_until: states[id],
          })),
      ),
    ),
    findByKeys: jest.fn(() => ok([])),
    upsertActivity: jest.fn((_rows: unknown[]) => ok(null)),
    upsertStates: jest.fn((rows: typeof saved) => (saved.push(...rows), ok(null))),
    findQuietStates: jest.fn(),
    deleteForPeople: jest.fn(() => ok(null)),
    deleteStatesForPeople: jest.fn(() => ok(null)),
    deleteOlderThan: jest.fn((_before: string) => ok(null)),
    raiseHistoryFrom: jest.fn(() => ok(null)),
  }
  const svc = new PeopleActivityService(repo as never, {} as never)
  return { svc, repo, saved }
}

const event = (did: string, at: string, i = 0) => ({
  id: `${did}-${at}-${i}`,
  distinctId: did,
  eventKey: 'signed_up',
  label: 'Signed up',
  occurredAt: at,
  properties: {},
})

beforeEach(() => {
  fetchSince.mockReset()
  jest.spyOn(Date, 'now').mockReturnValue(NOW)
})
afterEach(() => jest.restoreAllMocks())

describe('PeopleActivityService.refresh', () => {
  it('does nothing for a project with no identified, active people', async () => {
    const { svc, repo } = make([])
    await svc.refresh({} as never, 'conn', 'u', 'p')
    expect(fetchSince).not.toHaveBeenCalled()
    expect(repo.upsertStates).not.toHaveBeenCalled()
  })

  it('stores a small project in one go', async () => {
    fetchSince.mockImplementation(async (_c, ids: string[]) =>
      ids.map(d => event(d, '2026-12-08T10:00:00Z')),
    )
    const { svc, repo, saved } = make(people(40))
    await svc.refresh({} as never, 'conn', 'u', 'p')
    expect(fetchSince).toHaveBeenCalledTimes(2) // 25 people a query
    expect(saved).toHaveLength(40)
    expect(saved.every(s => s.synced_until === new Date(NOW).toISOString())).toBe(true)
    expect(repo.upsertActivity.mock.calls.flatMap(c => c[0] as unknown[])).toHaveLength(40)
  })

  it('on a large project spends at most its query budget, and the people not reached go first next time', async () => {
    fetchSince.mockResolvedValue([])
    const all = people(3000) // three pages of the people list
    const { svc, repo, saved } = make(all)
    await svc.refresh({} as never, 'conn', 'u', 'p')
    expect(repo.findRecentPeople).toHaveBeenCalledTimes(4)
    expect(fetchSince).toHaveBeenCalledTimes(30)
    expect(saved).toHaveLength(30 * 25)

    // Next run: everyone stored has a state; the rest (no state) go first.
    const states = Object.fromEntries(saved.map(s => [s.person_id, s.synced_until]))
    const next = make(all, states)
    fetchSince.mockClear()
    await next.svc.refresh({} as never, 'conn', 'u', 'p')
    const firstIds = fetchSince.mock.calls[0][1] as string[]
    expect(states[firstIds[0].replace('did', 'person')]).toBeUndefined()
  })

  it('a very busy group stops part-way and is stored only up to where it read', async () => {
    // Every page is full (5000 rows), a minute later each time.
    let minute = 0
    fetchSince.mockImplementation(async (_c, ids: string[]) => {
      const at = new Date(Date.parse('2026-12-01T00:00:00Z') + minute++ * 60_000).toISOString()
      return Array.from({ length: 5000 }, (_, i) => event(ids[0], at, i))
    })
    const { svc, saved } = make(people(1))
    await svc.refresh({} as never, 'conn', 'u', 'p')
    expect(fetchSince).toHaveBeenCalledTimes(10)
    expect(Date.parse(saved[0].synced_until)).toBeLessThan(NOW)
  })

  it('never throws when the tables aren’t there yet', async () => {
    const { svc, repo } = make(people(1))
    repo.findRecentPeople.mockReturnValueOnce(
      Promise.resolve({ data: null, error: { code: 'PGRST205', message: 'missing' } }) as never,
    )
    await expect(svc.refresh({} as never, 'conn', 'u', 'p')).resolves.toBeUndefined()
  })
})

describe('PeopleActivityService.trimNow', () => {
  it('drops quiet people page by page, then anything older than 6 months', async () => {
    const { svc, repo } = make([])
    repo.findQuietStates
      .mockReturnValueOnce(ok([{ person_id: 'a' }, { person_id: 'a' }, { person_id: 'b' }]))
      .mockReturnValueOnce(ok([{ person_id: 'c' }]))
      .mockReturnValueOnce(ok([]))
    await svc.trimNow(NOW)
    expect(repo.deleteForPeople.mock.calls).toEqual([[['a', 'b']], [['c']]])
    expect(repo.deleteStatesForPeople).toHaveBeenCalledTimes(2)
    const cutoff = repo.deleteOlderThan.mock.calls[0][0] as string
    expect(Math.round((NOW - Date.parse(cutoff)) / 86_400_000)).toBe(182)
    expect(repo.raiseHistoryFrom).toHaveBeenCalledWith(cutoff)
  })

  it('stops (and doesn’t loop forever) when a delete fails', async () => {
    const { svc, repo } = make([])
    repo.findQuietStates.mockReturnValue(ok([{ person_id: 'a' }]))
    repo.deleteForPeople.mockReturnValueOnce(
      Promise.resolve({ data: null, error: { message: 'timeout' } }) as never,
    )
    await expect(svc.trimNow(NOW)).resolves.toBeUndefined()
    expect(repo.findQuietStates).toHaveBeenCalledTimes(1)
    expect(repo.deleteOlderThan).not.toHaveBeenCalled()
  })
})
