-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS insights_usage_hourly_rollups_session_idx
  ON opengeni_private.insights_usage_hourly_rollups (account_id, workspace_id, session_id, hour);
