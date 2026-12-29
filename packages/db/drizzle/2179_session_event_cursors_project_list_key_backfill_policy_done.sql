-- deployment-mode: rolling
-- 2177's fill is complete: remove 2175's owner-only policy. Only the catalog changes.

DROP POLICY IF EXISTS session_project_list_key_backfill ON session_event_cursors;
