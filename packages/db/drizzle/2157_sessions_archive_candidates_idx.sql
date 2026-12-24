-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_archive_candidates_idx
ON sessions (archived_at, created_at, id) WHERE content_archive_state IS NULL;
