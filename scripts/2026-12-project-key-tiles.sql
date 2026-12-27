-- ─── Tiles in a project's top row ───────────────────────────────────────
--
-- `project_settings.key_tiles` = the number tiles the user picked for the
-- top of their project page, in order (e.g. '{visitors,revenue}'). The ids
-- belong to the frontend.
--
--   NULL  — never picked: the page shows its default tiles.
--   '{}'  — picked none.
--
-- Until this is applied the backend reads NULL, and saving a choice answers
-- with a clear error (see backend/src/project-settings/).
--
-- Idempotent — safe to run more than once.

ALTER TABLE public.project_settings
  ADD COLUMN IF NOT EXISTS key_tiles TEXT[];
