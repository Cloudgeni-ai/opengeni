-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_command_receipts_actor_attempt_fk_idx
ON session_command_receipts (workspace_id, actor_attempt_id)
WHERE actor_attempt_id IS NOT NULL;
