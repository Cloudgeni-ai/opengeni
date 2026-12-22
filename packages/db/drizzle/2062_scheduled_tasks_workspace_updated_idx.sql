-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS scheduled_tasks_workspace_updated_idx
ON scheduled_tasks (workspace_id, updated_at) WHERE deleted_at IS NULL;
