import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { isMissingColumnError } from '../common/schema-compat'
import type { DataAccessAccount } from './data-access'

const BASE_COLS = 'user_id, plan_id, trial_started_at, trial_ends_at, stripe_subscription_id'
/** Added by scripts/2026-12-paid-only.sql; read without them until it's applied. */
const PAID_ONLY_COLS = `${BASE_COLS}, subscription_ended_at, polar_subscription_id`

/** PostgREST URL length: keep `in (...)` lists short. */
const IN_CHUNK = 200

export type DataAccessRow = DataAccessAccount & { user_id: string }

/** Reads for `DataAccessService` — the account columns the paid-only rule needs. */
@Injectable()
export class DataAccessRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  /**
   * One account, or null when the user has no row yet. `hasEndedColumn` is
   * false until scripts/2026-12-paid-only.sql is applied.
   */
  async findAccount(
    userId: string,
  ): Promise<{ data: DataAccessRow | null; error: { message: string } | null; hasEndedColumn: boolean }> {
    const run = (cols: string) =>
      this.supabaseService.getClient().from('accounts').select(cols).eq('user_id', userId).maybeSingle()
    const withEnded = await run(PAID_ONLY_COLS)
    if (!isMissingColumnError(withEnded.error)) {
      return { data: withEnded.data as unknown as DataAccessRow | null, error: withEnded.error, hasEndedColumn: true }
    }
    const legacy = await run(BASE_COLS)
    return { data: legacy.data as unknown as DataAccessRow | null, error: legacy.error, hasEndedColumn: false }
  }

  /** Many accounts at once (crons). Users without a row are simply absent. */
  async findAccounts(userIds: string[]): Promise<{ data: DataAccessRow[]; error: { message: string } | null }> {
    const rows: DataAccessRow[] = []
    let cols = PAID_ONLY_COLS
    for (let i = 0; i < userIds.length; i += IN_CHUNK) {
      const chunk = userIds.slice(i, i + IN_CHUNK)
      const query = (c: string) =>
        this.supabaseService.getClient().from('accounts').select(c).in('user_id', chunk)
      let res = await query(cols)
      if (isMissingColumnError(res.error)) {
        cols = BASE_COLS
        res = await query(cols)
      }
      if (res.error) return { data: rows, error: res.error }
      rows.push(...((res.data ?? []) as unknown as DataAccessRow[]))
    }
    return { data: rows, error: null }
  }

  /** What a plan allows (null types = all). */
  async findPlanTypes(planId: string) {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('allowed_connection_types, is_custom_plan')
      .eq('id', planId)
      .maybeSingle()
    return {
      data: data as { allowed_connection_types: string[] | null; is_custom_plan: boolean | null } | null,
      error,
    }
  }

  findConnectionOwner(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('user_id')
      .eq('id', connectionId)
      .maybeSingle()
  }

  /** Users with a connection (OAuth or API key) to this Stripe account. */
  async findStripeAccountOwners(
    stripeAccountId: string,
  ): Promise<{ data: string[]; error: { message: string } | null }> {
    const client = this.supabaseService.getClient()
    const [manual, oauth] = await Promise.all([
      client
        .from('connections_stripe_manual')
        .select('connections!inner(user_id)')
        .eq('stripe_account_id', stripeAccountId),
      client
        .from('connections_stripe')
        .select('connections!inner(user_id)')
        .eq('stripe_account_id', stripeAccountId),
    ])
    const error = manual.error ?? oauth.error
    const owners = new Set<string>()
    for (const row of [...(manual.data ?? []), ...(oauth.data ?? [])] as unknown as {
      connections: { user_id: string } | { user_id: string }[] | null
    }[]) {
      const joined = Array.isArray(row.connections) ? row.connections : [row.connections]
      for (const c of joined) if (c?.user_id) owners.add(c.user_id)
    }
    return { data: [...owners], error }
  }
}
