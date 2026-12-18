-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS knowledge_index_jobs_account_due
ON knowledge_index_jobs (account_id, next_attempt_at, revision_id)
WHERE state IN ('pending', 'running');
