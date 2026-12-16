-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_channel_scheduled_task_idx
ON sessions (workspace_id, channel_id, scheduled_task_id)
WHERE channel_id IS NOT NULL AND scheduled_task_id IS NOT NULL;
