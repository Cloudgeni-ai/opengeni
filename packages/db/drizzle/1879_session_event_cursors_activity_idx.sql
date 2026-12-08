-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_event_cursors_workspace_activity_idx
ON session_event_cursors (workspace_id, activity_xid DESC, activity_at DESC, session_id DESC);
