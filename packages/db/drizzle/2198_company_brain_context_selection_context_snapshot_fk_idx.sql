-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS company_brain_context_selection_context_snapshot_fk_idx
ON company_brain_context_selection_receipts (workspace_id, turn_context_snapshot_id);
