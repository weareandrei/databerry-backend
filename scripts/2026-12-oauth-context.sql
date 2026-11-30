-- ─── OAuth flow context (project, reconnect, return path) ───────────────
--
-- Each OAuth start endpoint (/google-analytics, /calendly, /sentry,
-- /stripe → /oauth/start) accepts optional `projectId`,
-- `reconnectConnectionId` and `returnTo`. They're stored on the flow's
-- state row and read back in the callback:
--
--   project_id               new connection is scoped to this project
--                            (NULL → Common, the old behaviour)
--   reconnect_connection_id  replace this connection's credentials instead
--                            of creating a duplicate
--   return_to                frontend path to redirect to (validated:
--                            /hub… or /onboarding…, no '//', no scheme)
--
-- Stripe Connect had no state table — its `state` was the base64 user id,
-- which anyone could forge. `stripe_oauth_state` gives it a random,
-- single-use state like the other providers. Once this table exists the
-- legacy state is REJECTED (a flow started before the script ran fails
-- once with reason=state_invalid; the user just retries).
--
-- Until this is applied: the start endpoints still validate the params,
-- but the callbacks behave as before (new Common connection, redirect to
-- /hub/connections) and Stripe keeps the legacy state. One warning per
-- table is logged.
--
-- No foreign keys on the context columns: a project / connection deleted
-- mid-flow must not block the state insert or the callback, and the
-- callback re-checks ownership anyway.
--
-- Idempotent.

ALTER TABLE public.google_analytics_oauth_state ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE public.google_analytics_oauth_state ADD COLUMN IF NOT EXISTS reconnect_connection_id UUID;
ALTER TABLE public.google_analytics_oauth_state ADD COLUMN IF NOT EXISTS return_to TEXT;

ALTER TABLE public.calendly_oauth_state ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE public.calendly_oauth_state ADD COLUMN IF NOT EXISTS reconnect_connection_id UUID;
ALTER TABLE public.calendly_oauth_state ADD COLUMN IF NOT EXISTS return_to TEXT;

ALTER TABLE public.sentry_oauth_state ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE public.sentry_oauth_state ADD COLUMN IF NOT EXISTS reconnect_connection_id UUID;
ALTER TABLE public.sentry_oauth_state ADD COLUMN IF NOT EXISTS return_to TEXT;

CREATE TABLE IF NOT EXISTS public.stripe_oauth_state (
  state                   TEXT PRIMARY KEY,
  user_id                 UUID NOT NULL,
  project_id              UUID,
  reconnect_connection_id UUID,
  return_to               TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Service-role only (the backend); no policies → no anon / authenticated access.
ALTER TABLE public.stripe_oauth_state ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';
