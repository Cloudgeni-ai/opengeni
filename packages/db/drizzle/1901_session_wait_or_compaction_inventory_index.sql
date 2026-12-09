-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_wait_or_compaction_work_idx
  ON sessions (workspace_id, id) WHERE compact_requested OR input_wait_until IS NOT NULL;
