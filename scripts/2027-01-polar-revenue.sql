-- Polar (polar.sh) as a revenue source.
--
-- A user connects Polar by pasting an organization access token with read
-- access. The token is stored encrypted with the per-user envelope
-- (`common/crypto/encryption.ts`), like every other credential table.
-- Orders and subscriptions are read live from Polar: no data tables.
--
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.connections_polar (
  connection_id     UUID PRIMARY KEY REFERENCES public.connections(id) ON DELETE CASCADE,
  access_token      TEXT NOT NULL,
  organization_id   TEXT NOT NULL,
  organization_name TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only the backend (service role) reads it, as with the other credential tables.
ALTER TABLE public.connections_polar ENABLE ROW LEVEL SECURITY;

-- Starter may connect it too (Pro allows every type already).
UPDATE public.subscriptions
SET allowed_connection_types = allowed_connection_types || '["polar"]'::JSONB
WHERE id = 'starter'
  AND allowed_connection_types IS NOT NULL
  AND NOT allowed_connection_types ? 'polar';
