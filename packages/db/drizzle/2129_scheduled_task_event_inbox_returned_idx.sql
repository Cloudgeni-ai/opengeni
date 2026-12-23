-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS scheduled_task_event_inbox_returned_idx
ON scheduled_task_event_inbox (task_id, created_at) WHERE attempts > 0;
