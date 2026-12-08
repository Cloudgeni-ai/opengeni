-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_event_cursors_scheduled_task_activity_idx
ON session_event_cursors (workspace_id, scheduled_task_id, activity_xid DESC, activity_at DESC, session_id DESC)
WHERE scheduled_task_id IS NOT NULL;
