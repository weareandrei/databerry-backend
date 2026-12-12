import {
  BeforeApplicationShutdown,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common'
import * as Sentry from '@sentry/nestjs'
import { PgBoss } from 'pg-boss'
import { QUEUES, type QueueSpec } from './queues'

type Handler<T> = (data: T) => Promise<unknown>

/** A job's state as far as callers care. */
export type JobOutcome =
  | { state: 'completed'; output: unknown }
  | { state: 'failed'; error: string }
  | { state: 'pending' }

const PENDING_STATES = new Set(['created', 'retry', 'active'])

/**
 * Durable background jobs on Postgres (pg-boss).
 *
 * Work that used to run as fire-and-forget promises inside the web process
 * (Stripe backfills, People syncs) is queued here instead, so it:
 *   - survives deploys and crashes (heartbeat → retried on another run),
 *   - retries with exponential backoff instead of failing for good,
 *   - never runs twice at once for the same account / project, across
 *     any number of instances (see `queues.ts`).
 *
 * pg-boss keeps its own tables in the `pgboss` schema and creates them on
 * first start. It needs a session-mode connection — see `jobsDatabaseUrl`.
 *
 * Without a database URL (local dev without DATABASE_URL) jobs run
 * in-process like before, deduped per key in memory, with a warning.
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(JobsService.name)
  private readonly handlers = new Map<string, { spec: QueueSpec; handler: Handler<any> }>()
  private boss: PgBoss | null = null
  private ready: Promise<void> | null = null
  /** In-process fallback: keys with a job running, per queue. */
  private readonly inProcess = new Map<string, Set<string>>()

  /** True when jobs go through the durable queue (not the in-process fallback). */
  get durable(): boolean {
    return this.boss !== null
  }

  /**
   * Register the handler for a queue. Call from a provider's constructor or
   * `onModuleInit`; workers start once the app has booted. A handler that
   * throws is retried with backoff (see the queue's spec).
   */
  register<T>(spec: QueueSpec, handler: Handler<T>): void {
    this.handlers.set(spec.name, { spec, handler })
  }

  async onApplicationBootstrap(): Promise<void> {
    const url = jobsDatabaseUrl()
    if (!url) {
      this.logger.warn(
        'No DATABASE_URL / JOBS_DATABASE_URL — background jobs run in-process (not durable, single instance only)',
      )
      return
    }
    this.boss = new PgBoss({
      connectionString: url,
      application_name: 'databerry-jobs',
      max: 4,
    })
    this.boss.on('error', err => this.logger.error(`pg-boss: ${String(err)}`))
    this.ready = this.start(this.boss)
    try {
      await this.ready
    } catch (err) {
      // Serving requests matters more than the queue: fall back to
      // in-process jobs rather than failing the whole boot.
      this.logger.error(
        `Job queue failed to start — running jobs in-process instead: ${errorMessage(err)}`,
      )
      const boss = this.boss
      this.boss = null
      this.ready = null
      await boss.stop({ graceful: false }).catch(() => {})
    }
  }

  private async start(boss: PgBoss): Promise<void> {
    await boss.start()
    const specs = new Map<string, QueueSpec>(Object.values(QUEUES).map(q => [q.name, q]))
    for (const { spec } of this.handlers.values()) specs.set(spec.name, spec)
    for (const spec of specs.values()) await this.ensureQueue(boss, spec)
    for (const { spec, handler } of this.handlers.values()) {
      await boss.work<object>(
        spec.name,
        { localConcurrency: spec.concurrency, pollingIntervalSeconds: 2 },
        async ([job]) => {
          const started = Date.now()
          this.logger.log(
            `▶ ${spec.name} ${job.id} (attempt ${job.retryCount + 1}) ${JSON.stringify(job.data)}`,
          )
          try {
            const output = await handler(job.data)
            this.logger.log(
              `✓ ${spec.name} ${job.id} in ${Math.round((Date.now() - started) / 1000)}s`,
            )
            return output
          } catch (err) {
            const final = job.retryCount >= spec.retryLimit
            const line = `✗ ${spec.name} ${job.id} attempt ${job.retryCount + 1}${final ? ' (final)' : ''}: ${errorMessage(err)}`
            if (final) {
              this.logger.error(line)
              // Retries are exhausted — someone needs to look at this one.
              Sentry.captureException(err, {
                tags: { job: spec.name },
                extra: { jobId: job.id, attempts: job.retryCount + 1, data: job.data },
              })
            } else {
              this.logger.warn(line)
            }
            throw err
          }
        },
      )
    }
    this.logger.log(
      `Job queue started — workers: ${[...this.handlers.keys()].join(', ') || 'none'}`,
    )
  }

  private async ensureQueue(boss: PgBoss, spec: QueueSpec): Promise<void> {
    const options = {
      retryLimit: spec.retryLimit,
      retryDelay: spec.retryDelay,
      retryBackoff: true,
      retryDelayMax: spec.retryDelayMax,
      expireInSeconds: spec.expireInSeconds,
      deleteAfterSeconds: spec.deleteAfterSeconds,
    }
    if (await boss.getQueue(spec.name)) {
      await boss.updateQueue(spec.name, options)
      return
    }
    try {
      await boss.createQueue(spec.name, {
        ...options,
        policy: 'stately',
        heartbeatSeconds: spec.heartbeatSeconds,
      })
    } catch (err) {
      // Another instance created it between our check and insert.
      if (!(await boss.getQueue(spec.name))) throw err
    }
  }

  /** Graceful stop: running jobs get time to finish; the rest are retried later. */
  async beforeApplicationShutdown(): Promise<void> {
    if (!this.boss) return
    this.logger.log('Stopping job queue…')
    await this.boss.stop({ graceful: true, timeout: 25_000 }).catch(err => {
      this.logger.warn(`Job queue stop: ${errorMessage(err)}`)
    })
  }

  /**
   * Queue `data` on `spec`, keyed by `key`. Returns the job id, or null when
   * an identical job is already waiting (it will do the work) or when
   * running in-process.
   */
  async enqueue<T extends object>(spec: QueueSpec, key: string, data: T): Promise<string | null> {
    if (!this.boss) {
      this.runInProcess(spec, key, data)
      return null
    }
    await this.ready
    const id = await this.boss.send(spec.name, data, { singletonKey: key })
    if (id) this.logger.log(`+ ${spec.name} ${id} key=${key}`)
    return id
  }

  /** Enqueue without awaiting; a failure is logged (a sweep picks the work up later). */
  enqueueDetached<T extends object>(spec: QueueSpec, key: string, data: T): void {
    this.enqueue(spec, key, data).catch(err => {
      this.logger.error(`Could not queue ${spec.name} key=${key}: ${errorMessage(err)}`)
    })
  }

  /** Id of a waiting or running job for `key`, if any. */
  async pendingJobId(spec: QueueSpec, key: string): Promise<string | null> {
    if (!this.boss) return this.inProcess.get(spec.name)?.has(key) ? `in-process:${key}` : null
    await this.ready
    const jobs = await this.boss.findJobs(spec.name, { key, limit: 200 })
    return jobs.find(j => PENDING_STATES.has(j.state))?.id ?? null
  }

  /**
   * The job's outcome, polling until it finishes or `timeoutMs` passes
   * (then `pending`). A retry counts as still pending; `failed` means every
   * attempt failed.
   */
  async waitFor(spec: QueueSpec, id: string, timeoutMs: number): Promise<JobOutcome> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const outcome = await this.outcome(spec, id)
      if (outcome.state !== 'pending' || Date.now() >= deadline) return outcome
      await sleep(1000)
    }
  }

  private async outcome(spec: QueueSpec, id: string): Promise<JobOutcome> {
    if (!this.boss) {
      const key = id.replace(/^in-process:/, '')
      return this.inProcess.get(spec.name)?.has(key)
        ? { state: 'pending' }
        : { state: 'completed', output: null }
    }
    const [job] = await this.boss.findJobs(spec.name, { id })
    if (!job) return { state: 'failed', error: 'The job no longer exists' }
    if (job.state === 'completed') return { state: 'completed', output: job.output ?? null }
    if (job.state === 'failed' || job.state === 'cancelled') {
      return { state: 'failed', error: failureMessage(job.output) }
    }
    return { state: 'pending' }
  }

  /** No queue database: run now, detached, at most once per key at a time. */
  private runInProcess<T>(spec: QueueSpec, key: string, data: T): void {
    const entry = this.handlers.get(spec.name)
    if (!entry) {
      this.logger.error(`No handler registered for ${spec.name}`)
      return
    }
    const running = this.inProcess.get(spec.name) ?? new Set<string>()
    this.inProcess.set(spec.name, running)
    if (running.has(key)) return
    running.add(key)
    void entry
      .handler(data)
      .catch(err => this.logger.warn(`${spec.name} key=${key} failed: ${errorMessage(err)}`))
      .finally(() => running.delete(key))
  }
}

/**
 * Connection for pg-boss. It needs a SESSION-mode connection (it holds
 * locks across statements), which Supabase's transaction pooler (port
 * 6543, what DATABASE_URL usually is) doesn't give. `JOBS_DATABASE_URL`
 * wins; otherwise a Supabase pooler URL is switched to its session port,
 * 5432, on the same host and credentials.
 */
export function jobsDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.JOBS_DATABASE_URL?.trim()
  if (explicit) return explicit
  const url = env.DATABASE_URL?.trim()
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (parsed.hostname.endsWith('pooler.supabase.com') && parsed.port === '6543') {
      parsed.port = '5432'
      return parsed.toString()
    }
  } catch {
    // Not a URL we understand — use it as given.
  }
  return url
}

function failureMessage(output: unknown): string {
  if (output && typeof output === 'object' && 'message' in output) {
    return String((output as { message: unknown }).message)
  }
  return 'The job failed'
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
