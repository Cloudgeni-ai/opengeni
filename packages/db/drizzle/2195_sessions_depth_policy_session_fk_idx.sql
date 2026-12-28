-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_depth_policy_session_fk_idx
ON sessions (workspace_id, nested_agent_depth_policy_session_id)
WHERE nested_agent_depth_policy_session_id IS NOT NULL;
