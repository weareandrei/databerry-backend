-- Activity timeline: "everything in project P between T1 and T2, in time
-- order" (GET /people/timeline). The existing indexes lead with person_id
-- or (project_id, event_definition_id), so neither serves a plain project +
-- time-range scan.
--
-- CONCURRENTLY so it doesn't lock people_events while it builds; run it on
-- its own (not inside a transaction block).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_people_events_project_time
  ON people_events (project_id, occurred_at);
