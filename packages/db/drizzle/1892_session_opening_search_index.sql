-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_opening_search_trgm_idx
  ON session_opening_search USING gin (workspace_id, document gin_trgm_ops);
