-- ─── Atomic daily-counter increment ──────────────────────────────────────
--
-- `increment_view_value(view_id, date, by)` adds `by` to the
-- views_values row for (view_id, date), creating it if needed, in one
-- statement per row — so concurrent custom-webhook hits can't lose
-- increments. The old code did read → +1 → write from Node, and two
-- simultaneous requests both wrote the same "n+1".
--
-- Used by CustomWebhookService.incrementDailyCounter. Until this is
-- applied the backend logs one warning and falls back to the old
-- read-modify-write (racy, but working).
--
-- Written as UPDATE-then-INSERT (retrying the UPDATE on a unique
-- violation) so it doesn't depend on the exact name/shape of the unique
-- constraint on views_values. A non-numeric stored value counts as 0,
-- like the old parseInt fallback.
--
-- Idempotent — CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION public.increment_view_value(
  p_view_id UUID,
  p_date    DATE,
  p_by      NUMERIC DEFAULT 1
)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v TEXT;
BEGIN
  UPDATE public.views_values
     SET value = ((CASE WHEN value ~ '^-?[0-9]+(\.[0-9]+)?$' THEN value::NUMERIC ELSE 0 END) + p_by)::TEXT,
         updated_at = now()
   WHERE view_id = p_view_id AND created_at = p_date
  RETURNING value INTO v;
  IF FOUND THEN
    RETURN v;
  END IF;

  BEGIN
    INSERT INTO public.views_values (view_id, created_at, value, needs_sync)
    VALUES (p_view_id, p_date, p_by::TEXT, false)
    RETURNING value INTO v;
    RETURN v;
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent call inserted the row first — add to it instead.
    UPDATE public.views_values
       SET value = ((CASE WHEN value ~ '^-?[0-9]+(\.[0-9]+)?$' THEN value::NUMERIC ELSE 0 END) + p_by)::TEXT,
           updated_at = now()
     WHERE view_id = p_view_id AND created_at = p_date
    RETURNING value INTO v;
    RETURN v;
  END;
END;
$$;

-- Backend (service role) only.
REVOKE ALL ON FUNCTION public.increment_view_value(UUID, DATE, NUMERIC) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_view_value(UUID, DATE, NUMERIC) TO service_role;
