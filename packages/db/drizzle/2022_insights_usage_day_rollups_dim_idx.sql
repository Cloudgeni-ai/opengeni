-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS insights_usage_day_rollups_dim_idx
  ON opengeni_private.insights_usage_day_rollups (workspace_id, account_id, dim_id, day);
