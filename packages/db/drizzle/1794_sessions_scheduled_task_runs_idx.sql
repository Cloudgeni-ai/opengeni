-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_scheduled_task_runs_idx
ON sessions (workspace_id, scheduled_task_id, activity_xid DESC, updated_at DESC, id DESC, created_at)
WHERE scheduled_task_id IS NOT NULL;
