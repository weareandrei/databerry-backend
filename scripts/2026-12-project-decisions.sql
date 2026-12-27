-- ─── Decisions on the overview graph ────────────────────────────────────
--
-- A decision is a dated note a founder pins to their project's graph
-- ("Switched from Google Ads to Facebook Ads"). It shows as a marker on
-- the overview chart, and Databerry can compare the weeks before and
-- after it (see backend/src/decisions/).
--
--   happened_on  — the day it took effect (a date, not a time: decisions
--                  are read at day level on the graph).
--   analysis     — the last before/after comparison: the numbers used and
--                  the AI's write-up. Cleared when the date changes.
--
-- Idempotent — safe to run more than once.

CREATE TABLE IF NOT EXISTS public.project_decisions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   UUID NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  happened_on  DATE NOT NULL,
  title        TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  note         TEXT CHECK (note IS NULL OR char_length(note) <= 1000),
  analysis     JSONB,
  analyzed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_project_decisions_project
  ON public.project_decisions (project_id, happened_on);
CREATE INDEX IF NOT EXISTS idx_project_decisions_user
  ON public.project_decisions (user_id);

ALTER TABLE public.project_decisions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'project_decisions' AND policyname = 'project_decisions_owner_only'
  ) THEN
    CREATE POLICY "project_decisions_owner_only" ON public.project_decisions
      FOR ALL USING (auth.uid() = user_id);
  END IF;
END $$;
