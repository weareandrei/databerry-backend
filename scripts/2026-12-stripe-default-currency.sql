-- ─── Stripe account reporting currency ───────────────────────────────────
--
-- `stripe_accounts.default_currency` = Stripe's `account.default_currency`
-- (lower-case ISO code, e.g. 'usd'). Revenue tiles / the overview chart /
-- workspace totals sum ONLY charges in this currency and report it next to
-- the amount (see backend/src/stripe/views/currency.ts) — charges in other
-- currencies used to be added together and shown as USD.
--
-- Written on account upsert (connection create / OAuth connect). Existing
-- accounts stay NULL until they reconnect; while NULL (or before this
-- script is applied) the backend falls back to the currency with the most
-- charges in the range being aggregated.
--
-- Idempotent — safe to run more than once.

ALTER TABLE public.stripe_accounts
  ADD COLUMN IF NOT EXISTS default_currency TEXT;
