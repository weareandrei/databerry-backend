-- ─── Paid-only data + card trial + new plan limits + Polar billing ──────
--
-- Databerry now pulls new data only for accounts with a paid plan or a
-- running trial. Everyone else keeps the dashboard and what's already
-- stored, but nothing new is fetched from their tools and their incoming
-- webhooks are acknowledged without being recorded (see
-- `src/billing/data-access.ts`). Billing moves from Stripe to Polar
-- (polar.sh, merchant of record). Both paid plans now start with a 7-day
-- trial through Polar checkout with a card (once per account); the old
-- card-less trial is retired.
--
-- 1. `accounts.subscription_ended_at` — written by the billing webhook
--    when a subscription ends and the account drops back to 'free'. It
--    tells "subscription ended" apart from "trial ended" / "never
--    subscribed" in the app. Until this runs the backend logs one warning
--    and ended subscriptions read as "trial ended" / "never subscribed".
--
-- 2. Backfill: every free account that never started a trial is recorded
--    as having had one from signup (created_at → created_at + 7 days). For
--    almost everyone that trial ended long ago, so their data pauses and
--    the card trial isn't offered again (checkout charges at once).
--    Accounts created after this runs have no trial and can start one.
--
-- 3. Plan catalogue (`subscriptions`), prices in EUR:
--      Starter  €9/mo, €5 the first month. 3 projects, 20 views per
--               project, every integration except MCP and the API
--               (custom `webhook` connections). 7-day card trial.
--      Pro      €15/mo, €5 the first month. 10 projects, unlimited views
--               (max_views_per_project NULL), every integration incl. MCP
--               and the API. 7-day card trial.
--    Event-tier variation rows (starter_250k, …) are not touched.
--
-- 4. Polar billing columns:
--      subscriptions.polar_product_id   the Polar product sold for the plan
--      subscriptions.polar_discount_id  its intro discount (€5 first month)
--      accounts.polar_subscription_id   the account's current subscription
--      accounts.billing_last_event_at   `modified_at` of the last
--                                       subscription state the webhook
--                                       applied (out-of-order protection)
--    The account is the Polar customer's external id (our user id), so no
--    Polar customer id is stored. The Stripe billing columns
--    (stripe_customer_id, stripe_subscription_id, stripe_last_event_created,
--    stripe_price_id, stripe_intro_coupon_id) stay for history; the code no
--    longer reads or writes them. Webhook dedupe reuses
--    stripe_processed_events (source 'polar_billing', ids 'polar:<id>').
--    Fill the product / discount ids with the template at the bottom.
--
-- Idempotent — safe to run more than once.

-- 1 ─────────────────────────────────────────────────────────────────────
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS subscription_ended_at TIMESTAMPTZ;

-- 2 ─────────────────────────────────────────────────────────────────────
UPDATE public.accounts
SET trial_started_at = created_at,
    trial_ends_at    = created_at + INTERVAL '7 days'
WHERE (plan_id = 'free' OR plan_id IS NULL)
  AND trial_started_at IS NULL;

-- 3 ─────────────────────────────────────────────────────────────────────
-- NULL now means "unlimited views per project" (Pro). The column was
-- NOT NULL; dropping that is a no-op when already done.
ALTER TABLE public.subscriptions
  ALTER COLUMN max_views_per_project DROP NOT NULL;

UPDATE public.subscriptions
SET price_monthly_cents       = 900,
    intro_price_monthly_cents = 500,
    intro_duration_months     = 1,
    max_projects              = 3,
    max_views_per_project     = 20,
    -- Every connection type the backend supports, minus 'mcp' and
    -- 'webhook' (the API).
    allowed_connection_types  =
      '["posthog", "stripe", "stripe_manual", "google_analytics", "calendly", "sentry", "vercel"]'::JSONB
WHERE id = 'starter';

UPDATE public.subscriptions
SET price_monthly_cents       = 1500,
    intro_price_monthly_cents = 500,
    intro_duration_months     = 1,
    max_projects              = 10,
    max_views_per_project     = NULL,
    allowed_connection_types  = NULL
WHERE id = 'pro';

-- 4 ─────────────────────────────────────────────────────────────────────
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS polar_product_id  TEXT,
  ADD COLUMN IF NOT EXISTS polar_discount_id TEXT;

ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS polar_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS billing_last_event_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS subscriptions_polar_product_id_idx
  ON public.subscriptions (polar_product_id);

-- ─── TEMPLATE — run once the products and discounts exist in Polar ──────
--
-- Products: monthly, Starter €9 and Pro €15, each with a 7-day trial.
-- Discounts: fixed €4 off, duration "repeating" for 1 month, limited to
-- its product (→ €5 the first paid month). Ids are in the Polar dashboard
-- (product / discount → ⋯ → Copy ID). Use the sandbox ids on a sandbox
-- database, the production ids on production.
--
-- UPDATE public.subscriptions
-- SET polar_product_id  = 'REPLACE_ME_starter_product_id',
--     polar_discount_id = 'REPLACE_ME_starter_discount_id'
-- WHERE id = 'starter';
--
-- UPDATE public.subscriptions
-- SET polar_product_id  = 'REPLACE_ME_pro_product_id',
--     polar_discount_id = 'REPLACE_ME_pro_discount_id'
-- WHERE id = 'pro';
