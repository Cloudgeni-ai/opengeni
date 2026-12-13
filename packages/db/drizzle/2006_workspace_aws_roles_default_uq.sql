-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_aws_roles_default_uq ON workspace_aws_roles (workspace_id) WHERE is_default;
