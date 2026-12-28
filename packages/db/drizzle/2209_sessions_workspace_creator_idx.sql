-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_workspace_creator_idx
ON sessions (workspace_id, created_by_kind, created_by_subject_id);
