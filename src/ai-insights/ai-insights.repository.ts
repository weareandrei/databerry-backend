import { Injectable } from '@nestjs/common'
import { isMissingColumnError } from '../common/schema-compat'
import { SupabaseService } from '../supabase/supabase.service'
import type { AiInsight, AiInsightsReason } from './ai-insights.types'

/** `user_activity` and `ai_insights` — see scripts/2026-12-ai-insights.sql. */
@Injectable()
export class AiInsightsRepository {
  constructor(private readonly supabase: SupabaseService) {}

  private get db() {
    return this.supabase.getClient()
  }

  findActivity(userId: string) {
    return this.db.from('user_activity').select('last_active_at').eq('user_id', userId).maybeSingle()
  }

  touchActivity(userId: string, email: string | null) {
    return this.db
      .from('user_activity')
      .upsert({ user_id: userId, email, last_active_at: new Date().toISOString() }, { onConflict: 'user_id' })
  }

  /** Everyone who used Databerry since `since`. */
  findActiveSince(since: string) {
    return this.db.from('user_activity').select('user_id, email, last_active_at').gte('last_active_at', since)
  }

  /** The latest run that worked. */
  findLatest(userId: string) {
    return this.db
      .from('ai_insights')
      // `*`: `reason` is only there once scripts/2026-12-ai-insights-reason.sql is applied.
      .select('*')
      .eq('user_id', userId)
      .is('error', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
  }

  /** The latest run, worked or not: a failed one isn't retried straight away. */
  findLatestAttempt(userId: string) {
    return this.db
      .from('ai_insights')
      .select('created_at, error')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
  }

  /** Runs that worked since `since`: what the user has already been told. */
  findItemsSince(userId: string, since: string) {
    return this.db
      .from('ai_insights')
      .select('items')
      .eq('user_id', userId)
      .is('error', null)
      .gte('created_at', since)
  }

  async insert(
    userId: string,
    row: { stable: boolean; items: AiInsight[]; error?: string | null; reason?: AiInsightsReason | null },
  ) {
    const { reason, ...rest } = row
    if (!reason) return this.db.from('ai_insights').insert({ user_id: userId, ...rest })
    const res = await this.db.from('ai_insights').insert({ user_id: userId, ...rest, reason })
    // Before the reason script is applied, the run is still saved without it.
    if (isMissingColumnError(res.error)) return this.db.from('ai_insights').insert({ user_id: userId, ...rest })
    return res
  }

  /** Keeps 30 days of runs. */
  deleteOlderThan(before: string) {
    return this.db.from('ai_insights').delete().lt('created_at', before)
  }
}
