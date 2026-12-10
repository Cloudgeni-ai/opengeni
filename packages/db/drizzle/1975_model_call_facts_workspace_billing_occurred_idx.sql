-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS model_call_facts_workspace_billing_occurred_idx
ON model_call_facts (workspace_id, billing_path, occurred_at);
