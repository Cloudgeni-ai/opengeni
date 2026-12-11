-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS recording_events_writer_xact_idx
ON recording_events (workspace_id, writer_xact_id ASC NULLS FIRST, occurred_at, id);
