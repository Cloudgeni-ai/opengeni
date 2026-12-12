-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_content_blobs_shared_ref_idx
ON session_content_blobs (workspace_id, digest)
WHERE value IS NULL;
