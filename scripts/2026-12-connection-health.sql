-- ─── Connection health ───────────────────────────────────────────────────
--
-- Records whether each connection is working, so the UI can tell
-- "not connected" apart from "connected but broken" and show the right fix.
--
--   status         'ok' | 'needs_reauth' | 'needs_setup' | 'error'
--                  NULL = never checked since this script was applied.
--   last_error     short, sanitised message of the most recent failure
--                  (never tokens or response bodies). Kept after the
--                  connection heals, as history — read it with status.
--   last_ok_at     last time a provider call succeeded (refreshed at most
--                  every ~5 min per backend process).
--   last_error_at  when last_error was recorded.
--
-- Written by ConnectionHealthService (src/connections/connection-health.service.ts).
-- Until this is applied the backend logs one warning and skips the writes;
-- GET /connections returns status/lastError/lastOkAt as null.
--
-- Idempotent.

ALTER TABLE public.connections ADD COLUMN IF NOT EXISTS status        TEXT;
ALTER TABLE public.connections ADD COLUMN IF NOT EXISTS last_error    TEXT;
ALTER TABLE public.connections ADD COLUMN IF NOT EXISTS last_ok_at    TIMESTAMPTZ;
ALTER TABLE public.connections ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'connections_status_check'
  ) THEN
    ALTER TABLE public.connections
      ADD CONSTRAINT connections_status_check
      CHECK (status IS NULL OR status IN ('ok', 'needs_reauth', 'needs_setup', 'error'));
  END IF;
END $$;

-- PostgREST caches the schema; make the new columns visible right away.
NOTIFY pgrst, 'reload schema';
