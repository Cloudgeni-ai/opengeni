-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_skill_set_digest_idx
ON sessions (workspace_id, skill_set_digest)
WHERE skill_set_digest IS NOT NULL;
