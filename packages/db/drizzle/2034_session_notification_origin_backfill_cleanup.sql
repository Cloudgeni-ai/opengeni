-- deployment-mode: rolling
-- 2032's fill is complete: remove its owner-only policy on session_events
-- (2029) and its helper index (2031). Both drops only change the catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS session_events_notification_origin_backfill ON session_events;
DROP INDEX IF EXISTS session_events_notification_origin_backfill_idx;
