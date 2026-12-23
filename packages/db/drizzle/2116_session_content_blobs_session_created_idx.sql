-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_content_blobs_session_created_idx
ON session_content_blobs (session_id, created_at);
