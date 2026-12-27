import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

@Injectable()
export class PushRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  /** A token moves to whoever signed in on that phone last. */
  upsertToken(row: { token: string; user_id: string; platform: string | null }) {
    return this.supabaseService
      .getClient()
      .from('push_tokens')
      .upsert({ ...row, last_seen_at: new Date().toISOString() }, { onConflict: 'token' })
  }

  removeToken(token: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('push_tokens')
      .delete()
      .eq('token', token)
      .eq('user_id', userId)
  }

  findTokensByUser(userId: string) {
    return this.supabaseService
      .getClient()
      .from('push_tokens')
      .select('token')
      .eq('user_id', userId)
  }

  /** Tokens Expo says no longer reach a phone (app removed, token rotated). */
  removeTokens(tokens: string[]) {
    return this.supabaseService.getClient().from('push_tokens').delete().in('token', tokens)
  }
}
