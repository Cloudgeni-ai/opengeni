-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_turn_attempts_turn_fk_idx
ON session_turn_attempts (workspace_id, turn_id);
