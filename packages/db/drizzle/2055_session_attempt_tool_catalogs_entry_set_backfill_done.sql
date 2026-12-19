-- deployment-mode: rolling
-- 2053's fill is complete: remove its owner-only policy (2050) and helper
-- index (2052) on session_attempt_tool_catalogs. Both drops only change the
-- catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS session_attempt_tool_catalogs_entry_set_backfill ON session_attempt_tool_catalogs;
DROP INDEX IF EXISTS session_attempt_tool_catalogs_entry_set_backfill_idx;
