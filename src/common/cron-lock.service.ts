import { Injectable, Logger } from '@nestjs/common'
import { randomUUID } from 'crypto'
import { hostname } from 'os'
import { SupabaseService } from '../supabase/supabase.service'
import { isMissingSchemaError, warnOnce } from './schema-compat'
import * as Sentry from '@sentry/nestjs'

/**
 * "Only one run at a time" for @Cron jobs.
 *
 * Two layers:
 *   1. In-process: a tick is skipped while this process's previous run of
 *      the same job is still going (a slow sweep can outlast its interval).
 *   2. Cross-instance: a DB lease (`try_acquire_cron_lock`, see
 *      scripts/2026-12-cron-locks.sql) so that with several backend
 *      instances only one runs the job. If the script isn't applied — or
 *      the lease call fails — the job still runs, guarded by layer 1 only
 *      (fail-open: a missed nightly sync is worse than a duplicate one).
 */
@Injectable()
export class CronLockService {
  private readonly logger = new Logger(CronLockService.name)
  private readonly running = new Set<string>()
  private readonly holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`

  constructor(private readonly supabaseService: SupabaseService) {}

  /**
   * Run `fn` unless another run of `name` is in progress (here or, with the
   * lease, on another instance). `ttlSeconds` should comfortably exceed the
   * job's longest run; a crashed holder's lease expires after it. Returns
   * whether `fn` ran.
   */
  async runExclusive(name: string, ttlSeconds: number, fn: () => Promise<void>): Promise<boolean> {
    if (this.running.has(name)) {
      this.logger.warn(`Cron ${name}: previous run still in progress — skipping this tick`)
      return false
    }
    this.running.add(name)
    let leased = false
    try {
      const lease = await this.tryLease(name, ttlSeconds)
      if (lease === 'held-elsewhere') {
        this.logger.log(`Cron ${name}: running on another instance — skipping`)
        return false
      }
      leased = lease === 'acquired'
      await fn()
      return true
    } catch (err) {
      // Crons run outside any request, so no filter would report this.
      Sentry.captureException(err, { tags: { cron: name } })
      throw err
    } finally {
      this.running.delete(name)
      if (leased) await this.release(name)
    }
  }

  private async tryLease(
    name: string,
    ttlSeconds: number,
  ): Promise<'acquired' | 'held-elsewhere' | 'unavailable'> {
    const { data, error } = await this.supabaseService
      .getClient()
      .rpc('try_acquire_cron_lock', { p_name: name, p_holder: this.holder, p_ttl_seconds: ttlSeconds })
    if (error) {
      if (isMissingSchemaError(error)) {
        warnOnce(
          this.logger,
          'cron_locks',
          'try_acquire_cron_lock is missing — cron jobs use the in-process guard only. ' +
            'Apply scripts/2026-12-cron-locks.sql.',
        )
      } else {
        this.logger.warn(`Cron ${name}: lease call failed (${error.message}) — running anyway`)
      }
      return 'unavailable'
    }
    return data === true ? 'acquired' : 'held-elsewhere'
  }

  private async release(name: string): Promise<void> {
    const { error } = await this.supabaseService
      .getClient()
      .rpc('release_cron_lock', { p_name: name, p_holder: this.holder })
    if (error) this.logger.warn(`Cron ${name}: lease release failed: ${error.message}`)
  }
}
