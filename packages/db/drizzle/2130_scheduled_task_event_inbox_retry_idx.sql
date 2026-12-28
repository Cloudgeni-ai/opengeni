-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS scheduled_task_event_inbox_retry_idx
ON scheduled_task_event_inbox (retry_at) WHERE retry_at IS NOT NULL;
