-- ─── Drop a Stripe account's cached data when its last connection goes ───
--
-- The Stripe cache (stripe_charges / customers / subscriptions / products /
-- line_items) is keyed by `stripe_account_id`, not by user, so it can be
-- shared by several connections. Nothing removed it when the last
-- connection to an account was deleted — by "Remove connection", by
-- deleting the project it was scoped to (connections cascade), or by
-- deleting the user (everything cascades from auth.users). The data —
-- including customers' names and emails — stayed forever, which the Terms
-- (§9: "we wipe … the cached integration data we hold") promise it won't.
--
-- This trigger runs after a row leaves connections_stripe or
-- connections_stripe_manual (directly or through a cascade) and deletes
-- the `stripe_accounts` row when no credential row points at it any more.
-- Every cache table has ON DELETE CASCADE to stripe_accounts, so that one
-- delete clears them all. A large account (~100k charges) takes a few
-- seconds inside the deleting transaction.
--
-- Idempotent, safe to re-run. Not run by the backend.

CREATE OR REPLACE FUNCTION public.drop_orphaned_stripe_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.stripe_account_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.connections_stripe WHERE stripe_account_id = OLD.stripe_account_id)
     OR EXISTS (SELECT 1 FROM public.connections_stripe_manual WHERE stripe_account_id = OLD.stripe_account_id) THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.stripe_accounts WHERE id = OLD.stripe_account_id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS connections_stripe_drop_orphaned_account ON public.connections_stripe;
CREATE TRIGGER connections_stripe_drop_orphaned_account
  AFTER DELETE ON public.connections_stripe
  FOR EACH ROW EXECUTE FUNCTION public.drop_orphaned_stripe_account();

DROP TRIGGER IF EXISTS connections_stripe_manual_drop_orphaned_account ON public.connections_stripe_manual;
CREATE TRIGGER connections_stripe_manual_drop_orphaned_account
  AFTER DELETE ON public.connections_stripe_manual
  FOR EACH ROW EXECUTE FUNCTION public.drop_orphaned_stripe_account();

-- One-off sweep of accounts already orphaned before the trigger existed.
-- Review the count first:
--   SELECT count(*) FROM public.stripe_accounts a
--   WHERE NOT EXISTS (SELECT 1 FROM public.connections_stripe s WHERE s.stripe_account_id = a.id)
--     AND NOT EXISTS (SELECT 1 FROM public.connections_stripe_manual m WHERE m.stripe_account_id = a.id);
DELETE FROM public.stripe_accounts a
WHERE NOT EXISTS (SELECT 1 FROM public.connections_stripe s WHERE s.stripe_account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.connections_stripe_manual m WHERE m.stripe_account_id = a.id);
