-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_system_update_outbox_idle_episode_idx
  ON session_system_update_outbox (workspace_id, source_session_id, target_session_id,
    ((substring(dedupe_key from '^child-completion:[0-9a-f-]{36}:([0-9]{1,10})$'))::bigint))
  WHERE kind = 'child_terminal_result' AND dedupe_key ~ '^child-completion:[0-9a-f-]{36}:[0-9]{1,10}$';
