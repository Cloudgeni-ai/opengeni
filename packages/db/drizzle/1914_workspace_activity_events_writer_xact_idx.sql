-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS workspace_activity_events_writer_xact_idx
ON workspace_activity_events (workspace_id, writer_xact_id ASC NULLS FIRST, created_at, id);
