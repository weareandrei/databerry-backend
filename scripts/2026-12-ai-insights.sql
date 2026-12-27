-- AI insights on Home: a daily read of each user's numbers by the AI,
-- only for people who use Databerry (active in the last 7 days).
--
--   user_activity  when each user last used Databerry (written at most once
--                  an hour per user by the backend).
--   ai_insights    each run's result; Home shows the latest one.
--
-- Safe to run more than once.

create table if not exists public.user_activity (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text,
  last_active_at timestamptz not null default now()
);

create index if not exists user_activity_last_active_idx
  on public.user_activity (last_active_at desc);

alter table public.user_activity enable row level security;

create table if not exists public.ai_insights (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- Nothing worth saying: "Everything is as stable as it can be."
  stable boolean not null default false,
  -- [{ projectId, project, title, detail, metric, direction, importance }]
  items jsonb not null default '[]'::jsonb,
  -- Why a run failed, kept for the logs; Home then shows the one before.
  error text
);

create index if not exists ai_insights_user_created_idx
  on public.ai_insights (user_id, created_at desc);

alter table public.ai_insights enable row level security;
