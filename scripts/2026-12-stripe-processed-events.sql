-- ─── Stripe webhook idempotency ledger ───────────────────────────────────
--
-- One row per Stripe event id that was processed successfully, written by
-- `StripeEventLedger` (src/common/stripe-event-ledger.service.ts) for both
-- webhook endpoints (/webhooks/stripe = Connect, /billing/webhook = our
-- own subscriptions). Stripe retries deliveries, so a repeated event.id is
-- skipped instead of being applied twice.
--
-- Until this is applied the backend logs one warning and processes every
-- delivery without dedupe (the old behaviour).
--
-- Idempotent — safe to run more than once. Rows are only needed for as
-- long as Stripe may retry (3 days); prune old ones whenever, e.g.:
--   DELETE FROM public.stripe_processed_events WHERE processed_at < now() - interval '30 days';

CREATE TABLE IF NOT EXISTS public.stripe_processed_events (
  event_id     TEXT PRIMARY KEY,
  source       TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_processed_events_processed_at_idx
  ON public.stripe_processed_events (processed_at);

-- Backend-only table (service-role client). Enable RLS with no policies so
-- the anon / authenticated keys can't read or write it.
ALTER TABLE public.stripe_processed_events ENABLE ROW LEVEL SECURITY;
