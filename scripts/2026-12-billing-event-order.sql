-- ─── Billing webhook: out-of-order protection ────────────────────────────
--
-- `accounts.stripe_last_event_created` holds Stripe's `event.created`
-- (unix seconds) of the last subscription event applied to the account.
-- `BillingService.applySubscriptionEvent` ignores events older than it and
-- writes plan changes conditionally on it, so a delayed
-- `customer.subscription.updated` can't roll a newer state back.
--
-- Until this is applied the backend logs one warning and applies billing
-- events in arrival order (the old behaviour). The status → plan rules
-- and "only the current subscription can downgrade" work without it.
--
-- Idempotent — safe to run more than once. Existing rows start NULL
-- ("nothing applied yet"), which never blocks the next event.

ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS stripe_last_event_created BIGINT;
