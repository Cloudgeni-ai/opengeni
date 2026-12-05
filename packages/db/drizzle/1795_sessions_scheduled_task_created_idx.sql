-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_scheduled_task_created_idx
ON sessions (workspace_id, scheduled_task_id, created_at DESC, id DESC, updated_at)
WHERE scheduled_task_id IS NOT NULL;
