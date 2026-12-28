-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS company_brain_context_selection_attempt_fk_idx
ON company_brain_context_selection_receipts (workspace_id, created_by_attempt_id);
