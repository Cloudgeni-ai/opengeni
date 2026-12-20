-- deployment-mode: rolling
-- usage_events_workspace_metric_idx (workspace_id, event_type, occurred_at) is
-- an exact prefix of usage_events_workspace_metric_page_idx (workspace_id,
-- event_type, occurred_at, id). Every query the shorter index could serve, the
-- longer one serves with the same leading columns and order, so the planner
-- loses no plan. On a production-size deployment it was 0.77 GB with zero
-- scans across a month of statistics, while every write paid to maintain it.
-- Dropping an index only changes the catalog; the previous release reads the
-- same plans from the remaining index.
DROP INDEX IF EXISTS usage_events_workspace_metric_idx;
