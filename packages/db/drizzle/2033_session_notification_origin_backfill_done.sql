-- deployment-mode: rolling
-- 2032's fill is complete: remove its owner-only read policy on sessions
-- (2030). 2034 removes the one on session_events and the helper index; one
-- table per file, in the event writers' order (sessions, then
-- session_events). The drop only changes the catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS sessions_notification_origin_backfill_read ON sessions;
