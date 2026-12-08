-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_scheduled_task_backfill_idx
ON sessions (id)
WHERE scheduled_task_id IS NULL
  AND created_by_kind = 'service'
  AND created_by_subject_id = 'scheduler'
  AND (metadata ->> 'scheduledTaskId') IS NOT NULL;
