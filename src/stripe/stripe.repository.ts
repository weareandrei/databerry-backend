import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

@Injectable()
export class StripeRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  upsertAccount(row: {
    id: string
    display_name: string | null
    livemode: boolean
    default_currency?: string | null
  }) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .upsert(row, { onConflict: 'id', ignoreDuplicates: false })
  }

  updateAccount(id: string, update: Record<string, unknown>) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .update(update)
      .eq('id', id)
  }

  findLastSyncedAt(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('last_synced_at')
      .eq('id', id)
      .maybeSingle()
  }

  findBackfillStatusAndStartedAt(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('backfill_status, backfill_started_at')
      .eq('id', id)
      .maybeSingle()
  }

  findBackfillStatusAndLastSyncedAt(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('backfill_status, last_synced_at')
      .eq('id', id)
      .maybeSingle()
  }

  findBackfilledThrough(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('backfilled_through')
      .eq('id', id)
      .maybeSingle()
  }

  findBackfillInfo(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('backfill_status, backfill_error')
      .eq('id', id)
      .maybeSingle()
  }

  findAccountStatus(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('id, backfill_status, backfilled_through, last_synced_at, backfill_error')
      .eq('id', id)
      .maybeSingle()
  }

  findIdAndBackfillStatus(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('id, backfill_status')
      .eq('id', id)
      .maybeSingle()
  }

  /** One page (inclusive `from`..`to` row offsets) of backfilled account ids. */
  listCompleteAccountIds(from: number, to: number) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('id')
      .eq('backfill_status', 'complete')
      .order('id')
      .range(from, to)
  }

  /** One page of accounts whose backfill isn't complete (any other status, or none). */
  listIncompleteAccountIds(from: number, to: number) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('id')
      .or('backfill_status.is.null,backfill_status.neq.complete')
      .order('id')
      .range(from, to)
  }

  upsertCustomers(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_customers')
      .upsert(rows, { onConflict: 'id' })
  }

  findCustomerIdsByAccount(stripeAccountId: string, ids: string[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_customers')
      .select('id')
      .eq('stripe_account_id', stripeAccountId)
      .in('id', ids)
  }

  findCustomersByIds(ids: string[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_customers')
      .select('id, name, email, address_country, address_city')
      .in('id', ids)
  }

  upsertSubscriptions(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_subscriptions')
      .upsert(rows, { onConflict: 'id' })
  }

  /** Paged — see the note above the revenue reads. */
  findActiveSubscriptions(
    stripeAccountId: string,
    statuses: string[],
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_subscriptions')
      .select('id, monthly_amount_cents, currency, items')
      .eq('stripe_account_id', stripeAccountId)
      .in('status', statuses)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  /** With the dates needed to look back in time. Paged. */
  findSubscriptionsByStatus(
    stripeAccountId: string,
    statuses: string[],
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_subscriptions')
      .select('id, status, monthly_amount_cents, currency, items, created, canceled_at')
      .eq('stripe_account_id', stripeAccountId)
      .in('status', statuses)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  /** Same columns as `findSubscriptionsByStatus`. Paged. */
  findSubscriptionsCancelledSince(
    stripeAccountId: string,
    sinceISO: string,
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_subscriptions')
      .select('id, status, monthly_amount_cents, currency, items, created, canceled_at')
      .eq('stripe_account_id', stripeAccountId)
      .gte('canceled_at', sinceISO)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  countActiveSubscriptions(stripeAccountId: string, statuses: string[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_subscriptions')
      .select('id', { count: 'exact', head: true })
      .eq('stripe_account_id', stripeAccountId)
      .in('status', statuses)
  }

  countCanceledSubscriptionsSince(stripeAccountId: string, sinceISO: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_subscriptions')
      .select('id', { count: 'exact', head: true })
      .eq('stripe_account_id', stripeAccountId)
      .gte('canceled_at', sinceISO)
  }

  upsertProducts(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_products')
      .upsert(rows, { onConflict: 'stripe_account_id,id' })
  }

  findProductsByAccount(stripeAccountId: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_products')
      .select('id, name, active')
      .eq('stripe_account_id', stripeAccountId)
      .order('active', { ascending: false })
      .order('name', { ascending: true })
  }

  findProductIdsByAccount(stripeAccountId: string, ids: string[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_products')
      .select('id')
      .eq('stripe_account_id', stripeAccountId)
      .in('id', ids)
  }

  upsertCharge(row: Record<string, unknown>) {
    return this.supabaseService
      .getClient()
      .from('stripe_charges')
      .upsert(row, { onConflict: 'id' })
  }

  /** One page of charges (≤100) in one round-trip. */
  upsertCharges(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_charges')
      .upsert(rows, { onConflict: 'id' })
  }

  /**
   * Line-item rows of these charges (only `charge_id`). Callers pass one
   * page of ≤100 ids, so the `in` list fits the URL and the result
   * (a few rows per charge) stays far under the 1,000-row cap.
   */
  findLineItemChargeIds(chargeIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_line_items')
      .select('charge_id')
      .in('charge_id', chargeIds)
  }

  /** Resources the account's key can't read (scripts/2026-12-stripe-missing-permissions.sql). */
  findMissingPermissions(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('missing_permissions')
      .eq('id', id)
      .maybeSingle()
  }

  // ── Revenue reads ────────────────────────────────────────────────────────
  // Every query below feeds a total or a chart bucket, so each takes a
  // `page` and orders by primary key: callers MUST loop with
  // `fetchAllPages` (common/paginate.ts) — PostgREST caps an un-ranged
  // response at 1,000 rows without any error.

  findSucceededChargesInRange(
    stripeAccountId: string,
    fromISO: string,
    toExclusiveISO: string,
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_charges')
      .select('id, amount, currency, created, customer_id')
      .eq('stripe_account_id', stripeAccountId)
      .eq('status', 'succeeded')
      .gte('created', fromISO)
      .lt('created', toExclusiveISO)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  /**
   * Line items for `productIds` whose charge succeeded inside the range,
   * with the charge's created / currency / customer embedded (inner join on
   * the `charge_id` FK). Date-bounded server-side, so the row count scales
   * with the range, not with the account's lifetime.
   */
  findSucceededLineItemsInRange(
    stripeAccountId: string,
    productIds: string[],
    fromISO: string,
    toExclusiveISO: string,
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_line_items')
      .select('id, charge_id, amount, stripe_charges!inner(created, currency, customer_id, status)')
      .eq('stripe_account_id', stripeAccountId)
      .in('product_id', productIds)
      .eq('stripe_charges.status', 'succeeded')
      .gte('stripe_charges.created', fromISO)
      .lt('stripe_charges.created', toExclusiveISO)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  /** Which of these customers had already paid before `beforeISO`. Paged. */
  findEarlierPayers(
    stripeAccountId: string,
    customerIds: string[],
    beforeISO: string,
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_charges')
      .select('id, customer_id')
      .eq('stripe_account_id', stripeAccountId)
      .eq('status', 'succeeded')
      .in('customer_id', customerIds)
      .lt('created', beforeISO)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  /** `findEarlierPayers` for a connection that only tracks some products. Paged. */
  findEarlierPayersOfProducts(
    stripeAccountId: string,
    productIds: string[],
    customerIds: string[],
    beforeISO: string,
    page: { from: number; to: number },
  ) {
    return this.supabaseService
      .getClient()
      .from('stripe_line_items')
      .select('id, stripe_charges!inner(customer_id, created, status)')
      .eq('stripe_account_id', stripeAccountId)
      .in('product_id', productIds)
      .eq('stripe_charges.status', 'succeeded')
      .in('stripe_charges.customer_id', customerIds)
      .lt('stripe_charges.created', beforeISO)
      .order('id', { ascending: true })
      .range(page.from, page.to)
  }

  /** `default_currency` of the account; null when unknown or the column isn't there yet. */
  findAccountDefaultCurrency(id: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('default_currency')
      .eq('id', id)
      .maybeSingle()
  }

  deleteLineItemsByChargeId(chargeId: string) {
    return this.supabaseService
      .getClient()
      .from('stripe_line_items')
      .delete()
      .eq('charge_id', chargeId)
  }

  insertLineItems(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_line_items')
      .insert(rows)
  }
}
