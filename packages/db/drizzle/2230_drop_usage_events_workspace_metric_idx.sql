-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
DROP INDEX CONCURRENTLY IF EXISTS usage_events_workspace_metric_idx;
