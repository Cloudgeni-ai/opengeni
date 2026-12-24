-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS insights_usage_month_due_idx
  ON opengeni_private.insights_usage_day_rollup_scopes (month_due, workspace_id, account_id)
  WHERE ready AND levels AND levels_ready AND workspace_id IS NOT NULL;
