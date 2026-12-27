-- Why a run of AI insights has nothing to show, so Home can say what to do
-- ("connect a tool") instead of "everything is stable".
--
--   reason  'no_projects' | 'no_data' | null
--
-- Until this is applied the backend saves runs without it (and Home can't
-- tell "nothing connected" from "all stable"). Safe to run more than once.

alter table public.ai_insights add column if not exists reason text;
