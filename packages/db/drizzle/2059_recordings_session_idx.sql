-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS recordings_session_idx
ON recordings (workspace_id, session_id)
WHERE session_id IS NOT NULL;
