-- ─── RLS on every backend-only table ─────────────────────────────────────
--
-- Supabase's PostgREST exposes every `public` table to the anon key (which
-- ships in the web and mobile apps). A table without RLS can be read by
-- anyone: `GET /rest/v1/stripe_customers` would list every connected
-- business's customers (names, emails, cities), `connections_posthog` every
-- encrypted API key, `webhook_events` every custom event.
--
-- supabase-schema.sql only enables RLS on some tables; the Stripe cache
-- (stripe_accounts / charges / customers / line_items / products /
-- subscriptions), views / views_values and several credential tables
-- (connections_posthog, connections_stripe, connections_stripe_manual,
-- connections_calendly, connections_webhook, connections_webhook_keys,
-- connections_mcp) are created without it there.
--
-- The backend uses the service-role key, which bypasses RLS, so nothing it
-- does changes. The apps only read `subscriptions` and `wishlist` directly
-- (both left alone here); everything else goes through the API. Enabling
-- RLS with no policy = everyone but service_role is denied. Tables that
-- already have RLS + user policies keep them (ENABLE is a no-op).
--
-- Idempotent, safe to re-run. `IF EXISTS` skips tables a given database
-- doesn't have yet.
--
-- Check afterwards (should return no rows):
--   SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--   WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity;

ALTER TABLE IF EXISTS public.accounts                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.projects                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.folders                      ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.views                        ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.views_values                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_settings                ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.project_settings             ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.project_decisions            ENABLE ROW LEVEL SECURITY;

ALTER TABLE IF EXISTS public.connections                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_calendly         ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_google_analytics ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_mcp              ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_posthog          ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_sentry           ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_stripe           ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_stripe_manual    ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_vercel           ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_webhook          ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connections_webhook_keys     ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.connection_sync_state        ENABLE ROW LEVEL SECURITY;

ALTER TABLE IF EXISTS public.google_analytics_oauth_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.calendly_oauth_state         ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.sentry_oauth_state           ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_oauth_state           ENABLE ROW LEVEL SECURITY;

ALTER TABLE IF EXISTS public.stripe_accounts              ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_charges               ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_customers             ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_line_items            ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_products              ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_subscriptions         ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.stripe_processed_events      ENABLE ROW LEVEL SECURITY;

ALTER TABLE IF EXISTS public.people                       ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.people_identifiers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.people_events                ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.people_activity              ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.people_activity_state        ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.event_definitions            ENABLE ROW LEVEL SECURITY;

ALTER TABLE IF EXISTS public.webhook_events               ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.push_tokens                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ai_insights                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_activity                ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.cron_locks                   ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.founders_joined_month        ENABLE ROW LEVEL SECURITY;
