-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_attempt_tool_catalogs_entry_set_backfill_idx
ON session_attempt_tool_catalogs (attempt_id)
WHERE entry_set_digest IS NULL
  AND jsonb_typeof(content_refs -> 'entries') = 'array';
