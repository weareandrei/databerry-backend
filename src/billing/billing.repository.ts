import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

/**
 * Reads / writes for Databerry's own billing (Polar). Needs
 * scripts/2026-12-paid-only.sql (`subscriptions.polar_product_id`,
 * `polar_discount_id`, `accounts.polar_subscription_id`,
 * `billing_last_event_at`, `subscription_ended_at`). The old Stripe billing
 * columns (`stripe_customer_id`, `stripe_subscription_id`,
 * `stripe_price_id`, …) are kept in the database but no longer used here.
 */

export interface BillingState {
  user_id: string
  plan_id: string | null
  polar_subscription_id: string | null
  /** The subscription state (`modified_at`) last applied by the webhook. */
  billing_last_event_at: string | null
}

const PLAN_COLS = 'id, name, polar_product_id, polar_discount_id'

export interface PlanRow {
  id: string
  name: string | null
  polar_product_id: string | null
  polar_discount_id: string | null
}

/** What decides trial eligibility (see `isTrialEligible`). */
export interface TrialState {
  plan_id: string | null
  trial_started_at: string | null
  stripe_subscription_id: string | null
  polar_subscription_id: string | null
  subscription_ended_at: string | null
}

/** Columns a subscription event may write. */
export interface PlanPatch {
  plan_id: string
  polar_subscription_id: string | null
  trial_started_at?: string
  trial_ends_at?: string
  subscription_ended_at?: string
}

type DbError = { message: string } | null

@Injectable()
export class BillingRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  // ── subscriptions ───────────────────────────────────────────

  async findPlanById(planId: string): Promise<{ data: PlanRow | null; error: DbError }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .select(PLAN_COLS)
      .eq('id', planId)
      .maybeSingle()
    return { data: data as unknown as PlanRow | null, error }
  }

  /** Display name of a plan, or null. */
  async findPlanName(planId: string): Promise<string | null> {
    const { data } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('name')
      .eq('id', planId)
      .maybeSingle()
    return ((data as { name?: string | null } | null)?.name as string | null) ?? null
  }

  /** The plan sold as this Polar product. */
  async findPlanByPolarProductId(
    productId: string,
  ): Promise<{ data: { id: string } | null; error: DbError }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('id')
      .eq('polar_product_id', productId)
      .limit(1)
      .maybeSingle()
    return { data: data as { id: string } | null, error }
  }

  // ── accounts (billing fields) ─────────────────────────────────

  /** Trial / subscription history for checkout's trial decision. */
  async findTrialState(userId: string): Promise<{ data: TrialState | null; error: DbError }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('accounts')
      .select(
        'plan_id, trial_started_at, stripe_subscription_id, polar_subscription_id, subscription_ended_at',
      )
      .eq('user_id', userId)
      .maybeSingle()
    return { data: data as unknown as TrialState | null, error }
  }

  /** Plan + current subscription, for the webhook, checkout and GET /billing/subscription. */
  async findBillingState(userId: string): Promise<{ data: BillingState | null; error: DbError }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('accounts')
      .select('user_id, plan_id, polar_subscription_id, billing_last_event_at')
      .eq('user_id', userId)
      .maybeSingle()
    return { data: data as unknown as BillingState | null, error }
  }

  /**
   * Apply a plan change, conditionally: it only lands if no NEWER
   * subscription state has been applied in the meantime, which makes the
   * stale check atomic against concurrent deliveries. Returns
   * `applied: false` when that guard matched no row.
   */
  async applyPlanChange(
    userId: string,
    patch: PlanPatch,
    eventAt: string,
  ): Promise<{ applied: boolean; error: DbError }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('accounts')
      .update({ ...patch, billing_last_event_at: eventAt })
      .eq('user_id', userId)
      // Quoted: an ISO time contains reserved characters (`.` and `:`).
      .or(`billing_last_event_at.is.null,billing_last_event_at.lte."${eventAt}"`)
      .select('user_id')
    return { applied: !error && (data?.length ?? 0) > 0, error }
  }
}
