-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_archive_deletions_session_idx
ON opengeni_private.session_archive_object_deletions (workspace_id, session_id);
