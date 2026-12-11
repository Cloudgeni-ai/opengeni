-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS workspace_memberships_workspace_idx
ON workspace_memberships (workspace_id, id);
