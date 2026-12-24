-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_turns_active_attempt_fk_idx
ON session_turns (workspace_id, active_attempt_id)
WHERE active_attempt_id IS NOT NULL;
