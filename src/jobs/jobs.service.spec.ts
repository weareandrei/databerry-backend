import { JobsService, jobsDatabaseUrl } from './jobs.service'
import type { QueueSpec } from './queues'

describe('jobsDatabaseUrl', () => {
  it('prefers JOBS_DATABASE_URL', () => {
    expect(
      jobsDatabaseUrl({ JOBS_DATABASE_URL: 'postgres://a/b', DATABASE_URL: 'postgres://c/d' }),
    ).toBe('postgres://a/b')
  })

  it('switches a Supabase transaction-pooler URL to the session port', () => {
    expect(
      jobsDatabaseUrl({
        DATABASE_URL:
          'postgresql://postgres.ref:pw@aws-0-eu-west-1.pooler.supabase.com:6543/postgres',
      }),
    ).toBe('postgresql://postgres.ref:pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres')
  })

  it('leaves other URLs alone, and is null without one', () => {
    expect(jobsDatabaseUrl({ DATABASE_URL: 'postgres://localhost:6543/x' })).toBe(
      'postgres://localhost:6543/x',
    )
    expect(jobsDatabaseUrl({})).toBeNull()
  })
})

const fastSpec = (name: string): QueueSpec => ({
  name,
  retryLimit: 2,
  retryDelay: 1,
  retryDelayMax: 1,
  expireInSeconds: 60,
  heartbeatSeconds: 10,
  deleteAfterSeconds: 3600,
  concurrency: 2,
})

describe('JobsService without a database (in-process fallback)', () => {
  const saved = { ...process.env }
  beforeEach(() => {
    delete process.env.JOBS_DATABASE_URL
    delete process.env.DATABASE_URL
  })
  afterEach(() => {
    process.env = { ...saved }
  })

  it('runs the handler once per key at a time', async () => {
    const jobs = new JobsService()
    const spec = fastSpec('fallback-test')
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    const handler = jest.fn(() => gate)
    jobs.register(spec, handler)
    await jobs.onApplicationBootstrap()

    expect(jobs.durable).toBe(false)
    await jobs.enqueue(spec, 'k', {})
    await jobs.enqueue(spec, 'k', {})
    expect(handler).toHaveBeenCalledTimes(1)
    expect(await jobs.pendingJobId(spec, 'k')).not.toBeNull()

    release()
    await gate
    await new Promise(r => setImmediate(r))
    expect(await jobs.pendingJobId(spec, 'k')).toBeNull()
  })
})
