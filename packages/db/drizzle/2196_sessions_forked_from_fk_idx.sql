-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_forked_from_fk_idx
ON sessions (forked_from_session_id, account_id)
WHERE forked_from_session_id IS NOT NULL;
