-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_archive_deletions_due_idx
ON opengeni_private.session_archive_object_deletions (delete_after, enqueued_at, object_key);
