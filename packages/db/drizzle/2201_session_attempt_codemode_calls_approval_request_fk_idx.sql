-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_attempt_codemode_calls_approval_request_fk_idx
ON session_attempt_codemode_calls (approval_request_id)
WHERE approval_request_id IS NOT NULL;
