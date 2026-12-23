-- deployment-mode: rolling
-- 2143's fill is complete: remove 2141's owner-only policy. Only the catalog changes.

DROP POLICY IF EXISTS session_project_list_key_backfill ON session_event_cursors;
