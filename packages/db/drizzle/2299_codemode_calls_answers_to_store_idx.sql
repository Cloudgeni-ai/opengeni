-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_attempt_codemode_calls_answers_to_store_idx
ON session_attempt_codemode_calls (completed_at)
WHERE state = 'completed' AND result IS NOT NULL AND result_file_id IS NULL;
