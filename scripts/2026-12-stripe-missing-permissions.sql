-- Which Stripe resources an account's restricted key can't read
-- ('products', 'customers', 'subscriptions', 'invoices', 'checkout', …).
-- Written by every Stripe sync; read by connection health and
-- GET /stripe/accounts/:id/status so the UI can say which permission to add.
-- The backend works without it (it just can't remember between syncs).
ALTER TABLE stripe_accounts
  ADD COLUMN IF NOT EXISTS missing_permissions text[] NOT NULL DEFAULT '{}';
