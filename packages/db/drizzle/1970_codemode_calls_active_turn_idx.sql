-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_attempt_codemode_calls_active_turn_idx
ON session_attempt_codemode_calls (workspace_id, turn_id)
WHERE state IN ('queued', 'running', 'waiting_for_approval');
