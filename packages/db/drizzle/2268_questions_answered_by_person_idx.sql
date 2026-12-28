-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_human_input_requests_answered_by_idx
ON session_human_input_requests (workspace_id, responded_by, responded_at DESC)
WHERE status IN ('answered', 'skipped');
