// Only types are used from these: keep their import chains (DB, crypto) out.
jest.mock('./ai-insights.generator', () => ({ AiInsightsGenerator: class {} }))
jest.mock('../user-settings/user-settings.service', () => ({ UserSettingsService: class {} }))
jest.mock('../common/cron-lock.service', () => ({ CronLockService: class {} }))

import { AiInsightsService, INACTIVE_AFTER_MS } from './ai-insights.service'

const ok = <T>(data: T) => Promise.resolve({ data, error: null })

function make(
  opts: {
    tz?: string
    latestAttempt?: unknown
    latest?: unknown
    activity?: unknown
    told?: unknown[]
  } = {},
) {
  const repo = {
    findLatest: jest.fn(() => ok(opts.latest ?? null)),
    findLatestAttempt: jest.fn(() => ok(opts.latestAttempt ?? null)),
    findItemsSince: jest.fn(() => ok(opts.told ?? [])),
    findActivity: jest.fn(() => ok(opts.activity ?? null)),
    touchActivity: jest.fn(() => ok(null)),
    findActiveSince: jest.fn(() => ok([] as unknown[])),
    insert: jest.fn(() => ok(null)),
    deleteOlderThan: jest.fn(() => ok(null)),
  }
  const generator = {
    available: true,
    generate: jest.fn(async () => ({ stable: true, items: [], reason: null, prompts: [] })),
  }
  const userSettings = { get: jest.fn(async () => ({ timezone: opts.tz ?? 'UTC' })) }
  const cronLock = {
    runExclusive: jest.fn(
      async (_n: string, _t: number, fn: () => Promise<void>) => (await fn(), true),
    ),
  }
  const svc = new AiInsightsService(
    repo as never,
    generator as never,
    userSettings as never,
    cronLock as never,
  )
  return { svc, repo, generator, userSettings, cronLock }
}

const env = process.env.AI_INSIGHTS_EMAILS
beforeEach(() => (process.env.AI_INSIGHTS_EMAILS = '*'))
afterAll(() => (process.env.AI_INSIGHTS_EMAILS = env))

describe('AiInsightsService.isMorningAndDue', () => {
  it('waits for 6 o’clock in the user’s own timezone', async () => {
    // 04:00 UTC is 05:00 in Berlin (too early) but 23:00 the day before in New York.
    const at = new Date('2026-12-09T04:00:00Z')
    expect(await make({ tz: 'Europe/Berlin' }).svc.isMorningAndDue('u', at)).toBe(false)
    expect(await make({ tz: 'Asia/Tokyo' }).svc.isMorningAndDue('u', at)).toBe(true) // 13:00
  })

  it('runs once a day: not again after today’s read, again tomorrow', async () => {
    const latestAttempt = { created_at: '2026-12-09T06:05:00Z', error: null }
    const { svc } = make({ tz: 'UTC', latestAttempt })
    expect(await svc.isMorningAndDue('u', new Date('2026-12-09T18:00:00Z'))).toBe(false)
    expect(await svc.isMorningAndDue('u', new Date('2026-12-10T06:05:00Z'))).toBe(true)
  })

  it('judges "today" in the user’s timezone, not UTC', async () => {
    // Read at 07:00 in Auckland on the 10th (18:00 UTC on the 9th).
    const latestAttempt = { created_at: '2026-12-09T18:00:00Z', error: null }
    const { svc } = make({ tz: 'Pacific/Auckland', latestAttempt })
    // 20:00 UTC on the 9th is still the 10th in Auckland: already done.
    expect(await svc.isMorningAndDue('u', new Date('2026-12-09T20:00:00Z'))).toBe(false)
  })

  it('tries a failed run again after a few hours, not straight away', async () => {
    const latestAttempt = { created_at: '2026-12-09T07:00:00Z', error: 'Gemini 503' }
    const { svc } = make({ latestAttempt })
    expect(await svc.isMorningAndDue('u', new Date('2026-12-09T08:00:00Z'))).toBe(false)
    expect(await svc.isMorningAndDue('u', new Date('2026-12-09T10:01:00Z'))).toBe(true)
  })

  it('falls back to UTC for a broken timezone', async () => {
    const { svc } = make({ tz: 'Mars/Olympus' })
    expect(await svc.isMorningAndDue('u', new Date('2026-12-09T07:00:00Z'))).toBe(true)
  })
})

describe('AiInsightsService.runForUser', () => {
  it('tells the AI each earlier insight once, per project', async () => {
    const item = { projectId: 'p1', title: 'Sign-ups doubled', detail: '40 vs 20' }
    const { svc, generator } = make({
      told: [{ items: [item] }, { items: [item] }, { items: [{ ...item, projectId: 'p2' }] }],
    })
    await svc.runForUser('u', 'test')
    const told = (generator.generate.mock.calls[0] as unknown[])[2] as Map<string, string[]>
    expect(told.get('p1')).toEqual(['Sign-ups doubled: 40 vs 20'])
    expect(told.get('p2')).toEqual(['Sign-ups doubled: 40 vs 20'])
  })

  it('saves a failure (never throws) and only one run per user at a time', async () => {
    const { svc, generator, repo } = make()
    let release!: () => void
    generator.generate.mockImplementationOnce(
      () => new Promise((_, reject) => (release = () => reject(new Error('boom')))),
    )
    const first = svc.runForUser('u', 'a')
    await svc.runForUser('u', 'b') // skipped: one is going
    await new Promise(r => setImmediate(r))
    release()
    await first
    expect(generator.generate).toHaveBeenCalledTimes(1)
    expect(repo.insert).toHaveBeenCalledWith(
      'u',
      expect.objectContaining({ error: expect.stringContaining('boom') }),
    )
  })

  it('stores why nothing was read', async () => {
    const { svc, generator, repo } = make()
    generator.generate.mockResolvedValueOnce({
      stable: false,
      items: [],
      reason: 'no_data',
      prompts: [],
    } as never)
    await svc.runForUser('u', 'test')
    expect(repo.insert).toHaveBeenCalledWith('u', { stable: false, items: [], reason: 'no_data' })
  })
})

describe('AiInsightsService.getForUser', () => {
  it('says why it is off', async () => {
    process.env.AI_INSIGHTS_EMAILS = 'someone@else.com'
    expect((await make().svc.getForUser('u', 'me@x.com')).reason).toBe('disabled')
    process.env.AI_INSIGHTS_EMAILS = '*'
    const { svc, generator } = make()
    generator.available = false
    expect(await svc.getForUser('u', 'me@x.com')).toMatchObject({
      status: 'off',
      reason: 'not_configured',
    })
  })

  it('says the last read failed instead of starting another one', async () => {
    const latestAttempt = { created_at: new Date().toISOString(), error: 'boom' }
    const { svc, generator } = make({ latestAttempt })
    expect(await svc.getForUser('u', 'me@x.com')).toMatchObject({
      status: 'none',
      reason: 'failed',
    })
    expect(generator.generate).not.toHaveBeenCalled()
  })

  it('passes on a stored reason', async () => {
    const latest = {
      created_at: '2026-12-09T06:05:00Z',
      stable: false,
      items: [],
      reason: 'no_projects',
    }
    expect(await make({ latest }).svc.getForUser('u', 'me@x.com')).toMatchObject({
      status: 'ready',
      reason: 'no_projects',
    })
  })
})

describe('AiInsightsService.touch', () => {
  it('reads again for someone back after a week, once an hour at most', async () => {
    const activity = {
      last_active_at: new Date(Date.now() - INACTIVE_AFTER_MS - 60_000).toISOString(),
    }
    const { svc, generator, repo } = make({ activity })
    await svc.touch('u', 'me@x.com')
    await svc.touch('u', 'me@x.com')
    await new Promise(r => setImmediate(r))
    expect(repo.touchActivity).toHaveBeenCalledTimes(1)
    expect(generator.generate).toHaveBeenCalledTimes(1)
  })

  it('doesn’t for someone who was here yesterday', async () => {
    const { svc, generator } = make({
      activity: { last_active_at: new Date(Date.now() - 86_400_000).toISOString() },
    })
    await svc.touch('u', 'me@x.com')
    await new Promise(r => setImmediate(r))
    expect(generator.generate).not.toHaveBeenCalled()
  })
})

describe('AiInsightsService.morningRun', () => {
  it('runs under the cron lock, cleans up old runs, and skips users not on the list', async () => {
    process.env.AI_INSIGHTS_EMAILS = 'a@x.com'
    const { svc, repo, generator, cronLock } = make()
    repo.findActiveSince.mockReturnValueOnce(
      ok([
        { user_id: 'a', email: 'a@x.com' },
        { user_id: 'b', email: 'b@x.com' },
      ]),
    )
    jest.spyOn(svc, 'isMorningAndDue').mockResolvedValue(true)
    await svc.morningRun()
    expect(cronLock.runExclusive).toHaveBeenCalledWith(
      'ai-insights-morning',
      expect.any(Number),
      expect.any(Function),
    )
    expect(repo.deleteOlderThan).toHaveBeenCalled()
    expect(generator.generate.mock.calls.map(c => (c as unknown[])[0])).toEqual(['a'])
  })

  it('stops starting users when it runs out of time, so it never outlasts its lock', async () => {
    const { svc, repo, generator } = make()
    repo.findActiveSince.mockReturnValueOnce(
      ok([
        { user_id: 'a', email: 'a@x.com' },
        { user_id: 'b', email: 'b@x.com' },
      ]),
    )
    jest.spyOn(svc, 'isMorningAndDue').mockResolvedValue(true)
    const realNow = Date.now
    let t = realNow()
    jest.spyOn(Date, 'now').mockImplementation(() => t)
    generator.generate.mockImplementation(async () => {
      t += 41 * 60_000 // one slow user
      return { stable: true, items: [], reason: null, prompts: [] }
    })
    await svc.morningRun()
    expect(generator.generate).toHaveBeenCalledTimes(1)
    jest.restoreAllMocks()
  })
})
