import { Injectable, Logger } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { isMissingTableError, warnOnce } from './schema-compat'

/**
 * Idempotency ledger for incoming payment-provider webhooks, in the
 * `stripe_processed_events` table (named before billing moved to Polar):
 *   - `polar_billing` — the Polar billing webhook (`/billing/webhook`),
 *     ids stored as `polar:<webhook-id>`.
 *   - `billing` — the old Stripe billing webhook (history only).
 *   - `connect` — the archived Stripe Connect endpoint, see
 *     `src/stripe/README.md`.
 *
 * Providers deliver at-least-once and retry on any non-2xx, so the same
 * event id can arrive more than once. Controllers check `isProcessed`
 * after verifying the signature and call `markProcessed` only after the
 * event was handled successfully — a failed event is never recorded, so
 * the provider's retry gets a fresh attempt.
 *
 * This is check-then-mark (not claim-first): two deliveries of the same
 * event racing each other can both run. The handlers are idempotent
 * upserts, so that's harmless, and it avoids the claim-first failure mode
 * where a crash mid-processing leaves the event "claimed" forever.
 *
 * Needs `scripts/2026-12-stripe-processed-events.sql`. Until that's
 * applied every check returns "not processed" (one warning per process)
 * and events are handled without dedupe — the pre-script behaviour.
 */
@Injectable()
export class StripeEventLedger {
  private readonly logger = new Logger(StripeEventLedger.name)

  constructor(private readonly supabaseService: SupabaseService) {}

  async isProcessed(eventId: string): Promise<boolean> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('stripe_processed_events')
      .select('event_id')
      .eq('event_id', eventId)
      .maybeSingle()
    if (error) {
      this.warnMissing(error)
      // Unknown → process it. Handlers are idempotent; skipping a real
      // event because of a read error would be worse than a re-run.
      return false
    }
    return !!data
  }

  async markProcessed(eventId: string, source: 'connect' | 'billing' | 'polar_billing'): Promise<void> {
    const { error } = await this.supabaseService
      .getClient()
      .from('stripe_processed_events')
      .insert({ event_id: eventId, source })
    // 23505 = a concurrent delivery already recorded it; that's fine.
    if (error && error.code !== '23505') this.warnMissing(error)
  }

  private warnMissing(error: { code?: string; message?: string }) {
    if (isMissingTableError(error)) {
      warnOnce(
        this.logger,
        'stripe_processed_events',
        'stripe_processed_events table is missing — billing webhooks run WITHOUT dedupe. ' +
          'Apply scripts/2026-12-stripe-processed-events.sql.',
      )
      return
    }
    this.logger.warn(`stripe_processed_events access failed: ${error.message}`)
  }
}
