-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS preference_registry_snapshots_descriptor_set_idx
  ON preference_registry_snapshots (account_id, workspace_id, initiating_human_subject_id, descriptor_hash);
