-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS insights_usage_day_rollups_schedule_idx
  ON opengeni_private.insights_usage_day_rollups (workspace_id, account_id, scheduled_task_id, day)
  WHERE scheduled_task_id IS NOT NULL;
