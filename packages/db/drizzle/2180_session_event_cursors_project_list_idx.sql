-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_event_cursors_project_list_idx
ON session_event_cursors (workspace_id, project_list_key, scheduled_task_id, activity_xid DESC, activity_at DESC, session_id DESC)
WHERE project_list_key IS NOT NULL;
