-- deployment-mode: rolling
-- 2068's fill is complete: remove its owner-only read policy on sessions
-- (2066). 2070 removes the one on session_attempt_tool_catalogs and the
-- helper index; one table per file. The drop only changes the catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS sessions_tool_catalog_entry_set_backfill_read ON sessions;
