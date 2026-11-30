-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS workspaces_account_name_idx
ON workspaces (account_id, lower(name), id);
