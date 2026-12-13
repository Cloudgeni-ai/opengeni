-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_cloud_identities_default_uq ON workspace_cloud_identities (workspace_id, cloud) WHERE is_default;
