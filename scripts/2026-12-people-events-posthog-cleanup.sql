-- PostHog events are no longer copied into Databerry.
--
-- The Timeline and each person's activity now read PostHog events live from
-- PostHog (backend/src/people/live/). The app already ignores the PostHog rows
-- stored here, so this only frees the space they take. Stripe events stay.
--
-- Run it once, by hand, in the Supabase SQL editor. Safe to run again.

BEGIN;

DELETE FROM people_events pe
USING event_definitions ed
WHERE pe.event_definition_id = ed.id
  AND ed.source = 'posthog';

DELETE FROM event_definitions ed
WHERE ed.source = 'posthog'
  AND NOT EXISTS (SELECT 1 FROM people_events pe WHERE pe.event_definition_id = ed.id);

-- The old "events copied up to" marker. Harmless if left, but nothing reads it.
UPDATE connection_sync_state SET last_event_at = NULL WHERE last_event_at IS NOT NULL
  AND connection_id IN (SELECT id FROM connections WHERE type = 'posthog');

COMMIT;
