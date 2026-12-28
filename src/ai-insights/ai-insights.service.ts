import { Injectable, Logger, Optional } from '@nestjs/common'
import { DataAccessService } from '../billing/data-access.service'
import { Cron } from '@nestjs/schedule'
import { CronLockService } from '../common/cron-lock.service'
import { isMissingSchemaError, warnOnce } from '../common/schema-compat'
import { hourInTz, todayInTz, validTzOrUtc } from '../common/tz'
import { UserSettingsService } from '../user-settings/user-settings.service'
import { AiInsightsGenerator } from './ai-insights.generator'
import { AiInsightsRepository } from './ai-insights.repository'
import type { AiInsight, AiInsightsReason, AiInsightsResponse } from './ai-insights.types'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Not used for this long, a user is inactive: no daily read. */
export const INACTIVE_AFTER_MS = 7 * DAY_MS
/** The morning read happens from this local hour on. */
const MORNING_HOUR = 6
/** A run that failed isn't tried again for this long. */
const RETRY_AFTER_MS = 3 * HOUR_MS
/**
 * The morning run stops starting new users after this long, well inside its
 * 50-minute lease: past the lease another instance could start the same users.
 * Whoever is left is still due and goes in the next hour's run.
 */
const MORNING_RUN_BUDGET_MS = 40 * 60_000

/**
 * Who gets AI insights: `AI_INSIGHTS_EMAILS` in the env, comma-separated,
 * or `*` for everyone. Unset, nobody: a deploy can't start paying for
 * every customer by accident.
 */
export function aiInsightsEnabledFor(email: string | null | undefined): boolean {
  const list = (process.env.AI_INSIGHTS_EMAILS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean)
  if (list.includes('*')) return true
  return !!email && list.includes(email.trim().toLowerCase())
}

/**
 * Home's insights: read by the AI each morning for people who use
 * Databerry, and when someone comes back after a week away.
 */
@Injectable()
export class AiInsightsService {
  private readonly logger = new Logger(AiInsightsService.name)
  /** Users whose read is going on in this process. */
  private readonly running = new Set<string>()
  /** When this process last wrote each user's activity: at most once an hour. */
  private readonly touched = new Map<string, number>()

  constructor(
    private readonly repo: AiInsightsRepository,
    private readonly generator: AiInsightsGenerator,
    private readonly userSettings: UserSettingsService,
    private readonly cronLock: CronLockService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  /** Paid-only: a paused account keeps its last read but gets no new one. */
  private async isDataActive(userId: string): Promise<boolean> {
    return this.dataAccess ? this.dataAccess.isActive(userId) : true
  }

  /** What Home shows. */
  async getForUser(userId: string, email: string | null): Promise<AiInsightsResponse> {
    const empty = { reason: null, generatedAt: null, stable: false, items: [] as AiInsight[] }
    if (!aiInsightsEnabledFor(email)) return { status: 'off', ...empty, reason: 'disabled' }
    if (!this.generator.available) return { status: 'off', ...empty, reason: 'not_configured' }
    const { data, error } = await this.repo.findLatest(userId)
    if (error) {
      if (isMissingSchemaError(error)) {
        warnOnce(this.logger, 'ai_insights', 'ai_insights is missing: run scripts/2026-12-ai-insights.sql')
        return { status: 'off', ...empty, reason: 'not_configured' }
      }
      throw new Error(error.message)
    }
    const running = this.running.has(userId)
    if (!data) {
      if (running) return { status: 'running', ...empty }
      // A read that just failed isn't tried on every visit.
      const { data: attempt } = await this.repo.findLatestAttempt(userId)
      if (attempt && Date.now() - Date.parse(attempt.created_at as string) < RETRY_AFTER_MS)
        return { status: 'none', ...empty, reason: attempt.error ? 'failed' : null }
      if (!(await this.isDataActive(userId))) return { status: 'none', ...empty }
      // Never read before: start now, the panel waits for it.
      void this.runForUser(userId, 'first visit')
      return { status: 'running', ...empty }
    }
    return {
      status: running ? 'running' : 'ready',
      reason: ((data as { reason?: AiInsightsReason | null }).reason ?? null),
      generatedAt: data.created_at as string,
      stable: data.stable as boolean,
      items: (data.items as AiInsight[]) ?? [],
    }
  }

  /**
   * Called on every signed-in request; writes at most once an hour. Someone
   * back after a week away gets a fresh read straight away.
   */
  async touch(userId: string, email: string | null): Promise<void> {
    const now = Date.now()
    if (now - (this.touched.get(userId) ?? 0) < HOUR_MS) return
    this.touched.set(userId, now)
    try {
      const { data, error } = await this.repo.findActivity(userId)
      if (error) {
        if (isMissingSchemaError(error)) return warnOnce(this.logger, 'user_activity', 'user_activity is missing: run scripts/2026-12-ai-insights.sql')
        throw new Error(error.message)
      }
      const last = data?.last_active_at ? Date.parse(data.last_active_at as string) : null
      const { error: writeError } = await this.repo.touchActivity(userId, email)
      if (writeError) throw new Error(writeError.message)
      const returning = last !== null && now - last >= INACTIVE_AFTER_MS
      if (returning && aiInsightsEnabledFor(email)) void this.runForUser(userId, 'back after a week')
    } catch (err) {
      this.logger.warn(`activity for ${userId} not saved: ${String(err).slice(0, 200)}`)
    }
  }

  /** Reads and saves; never throws. */
  async runForUser(userId: string, reason: string): Promise<void> {
    if (this.running.has(userId) || !this.generator.available) return
    this.running.add(userId)
    const started = Date.now()
    try {
      // Paid-only: no new read for a paused account (checked inside the
      // "running" mark, so two callers can't both pass it).
      if (!(await this.isDataActive(userId))) return
      const result = await this.generator.generate(userId, new Date(), await this.alreadyTold(userId))
      const { error } = await this.repo.insert(userId, { stable: result.stable, items: result.items, reason: result.reason })
      if (error) throw new Error(error.message)
      this.logger.log(
        `AI insights for ${userId} (${reason}): ${result.items.length} items, ${result.prompts.length} projects, ${Date.now() - started}ms`,
      )
    } catch (err) {
      this.logger.warn(`AI insights for ${userId} (${reason}) failed: ${String(err).slice(0, 300)}`)
      await this.repo.insert(userId, { stable: false, items: [], error: String(err).slice(0, 500) }).then(
        () => undefined,
        () => undefined,
      )
    } finally {
      this.running.delete(userId)
    }
  }

  /** Last week's insights per project, so the same news isn't told every morning. */
  private async alreadyTold(userId: string): Promise<Map<string, string[]>> {
    const told = new Map<string, string[]>()
    const { data } = await this.repo.findItemsSince(userId, new Date(Date.now() - INACTIVE_AFTER_MS).toISOString())
    for (const row of data ?? []) {
      for (const item of (row.items as AiInsight[]) ?? []) {
        const list = told.get(item.projectId) ?? []
        // The same insight is in several runs: tell the AI once.
        const line = `${item.title}: ${item.detail}`
        if (!list.includes(line)) list.push(line)
        told.set(item.projectId, list)
      }
    }
    return told
  }

  /**
   * Every hour: active users whose morning it is and who haven't had today's
   * read get it. Inactive ones are left alone until they come back.
   */
  @Cron('0 5 * * * *')
  async morningRun(): Promise<void> {
    if (!this.generator.available || !process.env.AI_INSIGHTS_EMAILS) return
    await this.cronLock.runExclusive('ai-insights-morning', 50 * 60, async () => {
      const stopAt = Date.now() + MORNING_RUN_BUDGET_MS
      await this.repo.deleteOlderThan(new Date(Date.now() - 30 * DAY_MS).toISOString())
      const since = new Date(Date.now() - INACTIVE_AFTER_MS).toISOString()
      const { data, error } = await this.repo.findActiveSince(since)
      if (error) {
        if (!isMissingSchemaError(error)) this.logger.warn(`active users: ${error.message}`)
        return
      }
      const rows = (data ?? []) as { user_id: string; email: string | null }[]
      const active = this.dataAccess
        ? await this.dataAccess.activeUsers(rows.map(r => r.user_id))
        : new Set(rows.map(r => r.user_id))
      const skipped = rows.length - rows.filter(r => active.has(r.user_id)).length
      if (skipped > 0) this.logger.log(`AI insights morning run: ${skipped} user(s) skipped (data paused)`)
      for (const row of rows) {
        if (!active.has(row.user_id)) continue
        if (Date.now() > stopAt) {
          this.logger.warn('AI insights morning run out of time: the rest go next hour')
          break
        }
        const userId = row.user_id
        if (!aiInsightsEnabledFor(row.email)) continue
        if (!(await this.isMorningAndDue(userId))) continue
        await this.runForUser(userId, 'morning')
      }
    })
  }

  /** Whether the user's morning read is due now (public for tests). */
  async isMorningAndDue(userId: string, now: Date = new Date()): Promise<boolean> {
    const settings = await this.userSettings.get(userId).catch(() => null)
    const tz = validTzOrUtc(settings?.timezone)
    if (hourInTz(now, tz) < MORNING_HOUR) return false
    const { data } = await this.repo.findLatestAttempt(userId)
    if (!data) return true
    const at = new Date(data.created_at as string)
    // A failed run is tried again a little later, not tomorrow.
    if (data.error) return now.getTime() - at.getTime() >= RETRY_AFTER_MS
    // Once a day: today's read hasn't happened yet.
    return todayInTz(tz, at) < todayInTz(tz, now)
  }
}
