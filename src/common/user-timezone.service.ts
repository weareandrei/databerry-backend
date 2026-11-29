import { Injectable, Logger } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { validTzOrUtc } from './tz'

const TTL_MS = 5 * 60_000

/**
 * The user's stored IANA timezone (`user_settings.timezone`) for code
 * paths that have no request tz — crons and inbound webhooks — so their
 * "today" matches the day the user's dashboard shows. Falls back to
 * 'UTC' when the user never set one (or it's invalid / the read fails).
 *
 * Cached in-process for a few minutes: a cron run or a webhook burst hits
 * the same handful of users repeatedly, and a tz change taking up to
 * `TTL_MS` to apply is harmless.
 */
@Injectable()
export class UserTimezoneService {
  private readonly logger = new Logger(UserTimezoneService.name)
  private readonly cache = new Map<string, { tz: string; at: number }>()

  constructor(private readonly supabaseService: SupabaseService) {}

  async forUser(userId: string | null | undefined): Promise<string> {
    if (!userId) return 'UTC'
    const hit = this.cache.get(userId)
    if (hit && Date.now() - hit.at < TTL_MS) return hit.tz

    const { data, error } = await this.supabaseService
      .getClient()
      .from('user_settings')
      .select('timezone')
      .eq('user_id', userId)
      .maybeSingle()
    if (error) {
      this.logger.warn(`user_settings.timezone read failed (user=${userId}): ${error.message}`)
      return 'UTC'
    }
    const tz = validTzOrUtc((data?.timezone as string | null) ?? null)
    this.cache.set(userId, { tz, at: Date.now() })
    return tz
  }
}
