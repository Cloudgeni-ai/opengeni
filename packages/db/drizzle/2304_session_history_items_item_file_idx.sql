-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_history_items_item_file_idx
ON session_history_items (session_id, item_file_id)
WHERE item_file_id IS NOT NULL;
