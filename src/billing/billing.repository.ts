import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { isMissingColumnError } from '../common/schema-compat'

export interface BillingState {
  user_id: string
  plan_id: string | null
  stripe_subscription_id: string | null
  /** null when unset OR when the 2026-12 billing script isn't applied. */
  stripe_last_event_created: number | null
}

const BILLING_STATE_COLS = 'user_id, plan_id, stripe_subscription_id'

@Injectable()
export class BillingRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  // ── subscriptions ───────────────────────────────────────────

  async findPlanById(planId: string) {
    return this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('id, name, stripe_price_id, stripe_intro_coupon_id')
      .eq('id', planId)
      .single()
  }

  async findPlanByStripePriceId(priceId: string) {
    return this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('id')
      .eq('stripe_price_id', priceId)
      .single()
  }

  // ── accounts (billing fields) ─────────────────────────────────

  async findStripeCustomerId(userId: string) {
    return this.supabaseService
      .getClient()
      .from('accounts')
      .select('stripe_customer_id')
      .eq('user_id', userId)
      .single()
  }

  /**
   * Billing state for the subscription webhook, looked up by user id or
   * Stripe customer id. `hasEventColumn` is false when
   * `scripts/2026-12-billing-event-order.sql` hasn't been applied — the
   * caller then skips the out-of-order check (pre-script behaviour).
   */
  async findBillingState(
    by: { userId: string } | { customerId: string },
  ): Promise<{ data: BillingState | null; error: { message: string } | null; hasEventColumn: boolean }> {
    const run = (cols: string) => {
      const q = this.supabaseService.getClient().from('accounts').select(cols)
      return ('userId' in by ? q.eq('user_id', by.userId) : q.eq('stripe_customer_id', by.customerId))
        .limit(1)
        .maybeSingle()
    }
    const withEvent = await run(`${BILLING_STATE_COLS}, stripe_last_event_created`)
    if (!isMissingColumnError(withEvent.error)) {
      const row = withEvent.data as unknown as (BillingState & { stripe_last_event_created: unknown }) | null
      return {
        data: row
          ? { ...row, stripe_last_event_created: toNumberOrNull(row.stripe_last_event_created) }
          : null,
        error: withEvent.error,
        hasEventColumn: true,
      }
    }
    const legacy = await run(BILLING_STATE_COLS)
    const row = legacy.data as unknown as Omit<BillingState, 'stripe_last_event_created'> | null
    return {
      data: row ? { ...row, stripe_last_event_created: null } : null,
      error: legacy.error,
      hasEventColumn: false,
    }
  }

  /**
   * Apply a plan change. When `eventCreated` is given (the event-order
   * column exists) the write is conditional — it only lands if no NEWER
   * event has been applied in the meantime — which makes the stale check
   * atomic against concurrent deliveries. Returns `applied: false` when
   * that guard matched no row.
   */
  async applyPlanChange(
    userId: string,
    patch: { plan_id: string; stripe_subscription_id: string | null },
    eventCreated: number | null,
  ): Promise<{ applied: boolean; error: { message: string } | null }> {
    const client = this.supabaseService.getClient()
    if (eventCreated == null) {
      const { error } = await client.from('accounts').update(patch).eq('user_id', userId)
      return { applied: !error, error }
    }
    const { data, error } = await client
      .from('accounts')
      .update({ ...patch, stripe_last_event_created: eventCreated })
      .eq('user_id', userId)
      .or(`stripe_last_event_created.is.null,stripe_last_event_created.lte.${eventCreated}`)
      .select('user_id')
    if (isMissingColumnError(error)) {
      // Column vanished between read and write (or a partial apply) —
      // fall back to the unconditional write.
      return this.applyPlanChange(userId, patch, null)
    }
    return { applied: !error && (data?.length ?? 0) > 0, error }
  }

  /**
   * Store a newly created Stripe customer id, but only if the account still
   * has the id we saw before creating it (`expected`, null = none). Returns
   * the id that's stored afterwards — the caller's on success, or the one a
   * concurrent request wrote first.
   */
  async claimStripeCustomerId(
    userId: string,
    customerId: string,
    expected: string | null,
  ): Promise<{ storedId: string | null; error: { message: string } | null }> {
    const q = this.supabaseService
      .getClient()
      .from('accounts')
      .update({ stripe_customer_id: customerId })
      .eq('user_id', userId)
    const { data, error } = await (expected == null
      ? q.is('stripe_customer_id', null)
      : q.eq('stripe_customer_id', expected)
    ).select('stripe_customer_id')
    if (error) return { storedId: null, error }
    if ((data?.length ?? 0) > 0) return { storedId: customerId, error: null }
    const { data: current, error: readError } = await this.findStripeCustomerId(userId)
    return {
      storedId: (current?.stripe_customer_id as string | null) ?? null,
      error: readError,
    }
  }
}

function toNumberOrNull(v: unknown): number | null {
  if (v == null) return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}
