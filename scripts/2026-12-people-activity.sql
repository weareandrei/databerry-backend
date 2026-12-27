-- ─── Stored activity for active, identified people ──────────────────────
--
-- A person's dialog reads their history from here instead of asking
-- PostHog every time it opens. Only people worth it are stored:
--
--   - identified (an email, or a Stripe customer), AND
--   - seen in the last 30 days.
--
-- For each of them, up to 6 months of history, summarised: one row per
-- visit (its pages packed into `properties.steps`) and one row per custom
-- event ("Signed up", "Created an opportunity"). Raw page views and
-- clicks are not copied. Everyone else is still read live from PostHog.
--
-- A nightly job removes people who went quiet for 30 days and anything
-- older than 6 months (backend/src/people/activity/).
--
--   people_activity        — the stored rows.
--   people_activity_state  — per person and PostHog connection: stored
--                            from when, and up to when.
--
-- Idempotent — safe to run more than once.

CREATE TABLE IF NOT EXISTS public.people_activity (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id     UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  person_id      UUID NOT NULL REFERENCES public.people(id) ON DELETE CASCADE,
  connection_id  UUID NOT NULL REFERENCES public.connections(id) ON DELETE CASCADE,
  -- 'visit:<session id>' or 'event:<PostHog event uuid>'.
  activity_key   TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('visit', 'event')),
  occurred_at    TIMESTAMPTZ NOT NULL,
  ended_at       TIMESTAMPTZ,
  event_key      TEXT NOT NULL,
  label          TEXT NOT NULL,
  properties     JSONB NOT NULL DEFAULT '{}'::JSONB,
  UNIQUE (connection_id, activity_key)
);

CREATE INDEX IF NOT EXISTS idx_people_activity_person
  ON public.people_activity (person_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_people_activity_occurred
  ON public.people_activity (occurred_at);

ALTER TABLE public.people_activity ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.people_activity_state (
  person_id      UUID NOT NULL REFERENCES public.people(id) ON DELETE CASCADE,
  connection_id  UUID NOT NULL REFERENCES public.connections(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Stored history starts here (6 months before the first fill).
  history_from   TIMESTAMPTZ NOT NULL,
  -- Everything before this is stored.
  synced_until   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (person_id, connection_id)
);

ALTER TABLE public.people_activity_state ENABLE ROW LEVEL SECURITY;
