-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS site_data_collections_badge_idx
ON site_data_collections (workspace_id, site_id)
WHERE badge IS NOT NULL;
