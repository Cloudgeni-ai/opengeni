-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
DROP INDEX CONCURRENTLY IF EXISTS sessions_workspace_creator_updated_id_idx;
