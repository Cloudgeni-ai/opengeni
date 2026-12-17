-- deployment-mode: rolling
-- 2052's fill is complete: remove its owner-only policy (2049) and helper
-- index (2051) on session_attempt_tool_catalogs. Both drops only change the
-- catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS session_attempt_tool_catalogs_entry_set_backfill ON session_attempt_tool_catalogs;
DROP INDEX IF EXISTS session_attempt_tool_catalogs_entry_set_backfill_idx;
