-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
DROP INDEX CONCURRENTLY IF EXISTS session_events_command_output_page_idx;
