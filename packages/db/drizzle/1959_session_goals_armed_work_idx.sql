-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_goals_armed_work_idx
  ON session_goals (workspace_id, session_id)
  WHERE status = 'active' AND continuation_wake_revision > continuation_observed_revision;
