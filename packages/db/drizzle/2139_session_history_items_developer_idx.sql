-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_history_items_developer_idx
ON session_history_items (workspace_id, session_id, "position")
WHERE tool_call_id IS NULL
  AND item_ordered->>'type' = 'message'
  AND item_ordered->>'role' = 'developer';
