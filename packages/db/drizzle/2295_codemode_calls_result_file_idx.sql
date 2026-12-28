-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_attempt_codemode_calls_result_file_idx
ON session_attempt_codemode_calls (session_id, result_file_id)
WHERE result_file_id IS NOT NULL;
