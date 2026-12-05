-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_workspace_activity_unscheduled_idx
ON sessions (workspace_id, activity_xid DESC, updated_at DESC, id DESC)
WHERE scheduled_task_id IS NULL;
