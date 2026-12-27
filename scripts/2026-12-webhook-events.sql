-- ─── Webhook events + push notifications ────────────────────────────────
--
-- A customer's own product (e.g. their CRM or app) calls
-- POST /webhooks/custom/:webhookId when something happens there ("new
-- customer", "opportunity created"). Each call is saved as one row in
-- webhook_events, and the owner's phones get a push notification.
--
--   webhook_events            — one row per accepted call. Also what the
--                               1,000-calls-per-day limit counts.
--   connections_webhook.push_notifications
--                             — per-webhook switch for phone notifications.
--   push_tokens               — Expo push tokens of the owner's phones
--                               (the Databerry mobile app registers them).
--
-- Idempotent — safe to run more than once.

CREATE TABLE IF NOT EXISTS public.webhook_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id  UUID NOT NULL REFERENCES public.connections(id) ON DELETE CASCADE,
  event          TEXT NOT NULL CHECK (char_length(event) BETWEEN 1 AND 100),
  title          TEXT CHECK (title IS NULL OR char_length(title) <= 200),
  value          NUMERIC,
  currency       TEXT CHECK (currency IS NULL OR char_length(currency) = 3),
  properties     JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Recent events per webhook, and "how many calls today" for the limit.
CREATE INDEX IF NOT EXISTS idx_webhook_events_connection_created
  ON public.webhook_events (connection_id, created_at DESC);

-- Only the backend (service role) reads and writes these rows.
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.connections_webhook
  ADD COLUMN IF NOT EXISTS push_notifications BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS public.push_tokens (
  token         TEXT PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  platform      TEXT CHECK (platform IS NULL OR platform IN ('ios', 'android')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_push_tokens_user
  ON public.push_tokens (user_id);

ALTER TABLE public.push_tokens ENABLE ROW LEVEL SECURITY;
