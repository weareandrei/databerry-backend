-- ─── Cron leases (one runner per job across instances) ───────────────────
--
-- The backend's @Cron jobs (SchedulerService.syncPendingViews,
-- StripeReconcileService.reconcileAll) already skip a tick while their
-- previous run is still going IN THE SAME PROCESS. With more than one
-- backend instance, each instance would still run every job. This adds a
-- lease: a job runs only if it can take the lease for `name`.
--
-- Why a lease table and not pg_advisory_lock: PostgREST runs each RPC on a
-- pooled connection, so a session-level advisory lock taken in one call
-- can't be released in the next, and a transaction-level one ends with the
-- call. A row with an expiry survives that, and a crashed holder's lease
-- simply runs out after `p_ttl_seconds`.
--
-- Used by CronLockService (src/common/cron-lock.service.ts). Until this is
-- applied the backend logs one warning and relies on the in-process guard
-- only (the old behaviour, plus that guard).
--
-- Idempotent.

CREATE TABLE IF NOT EXISTS public.cron_locks (
  name         TEXT PRIMARY KEY,
  holder       TEXT NOT NULL,
  locked_until TIMESTAMPTZ NOT NULL
);

ALTER TABLE public.cron_locks ENABLE ROW LEVEL SECURITY;

-- TRUE when the caller now holds the lease (it was free, expired, or
-- already theirs); FALSE when someone else holds an unexpired lease.
CREATE OR REPLACE FUNCTION public.try_acquire_cron_lock(
  p_name        TEXT,
  p_holder      TEXT,
  p_ttl_seconds INTEGER
)
RETURNS BOOLEAN
LANGUAGE sql
AS $$
  INSERT INTO public.cron_locks AS l (name, holder, locked_until)
  VALUES (p_name, p_holder, now() + make_interval(secs => p_ttl_seconds))
  ON CONFLICT (name) DO UPDATE
    SET holder = EXCLUDED.holder, locked_until = EXCLUDED.locked_until
    WHERE l.locked_until < now() OR l.holder = EXCLUDED.holder
  RETURNING true;
$$;

CREATE OR REPLACE FUNCTION public.release_cron_lock(p_name TEXT, p_holder TEXT)
RETURNS VOID
LANGUAGE sql
AS $$
  DELETE FROM public.cron_locks WHERE name = p_name AND holder = p_holder;
$$;

REVOKE ALL ON FUNCTION public.try_acquire_cron_lock(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_cron_lock(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_cron_lock(TEXT, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_cron_lock(TEXT, TEXT) TO service_role;
