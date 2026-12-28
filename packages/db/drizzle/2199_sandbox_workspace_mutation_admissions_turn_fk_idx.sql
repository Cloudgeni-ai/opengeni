-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandbox_workspace_mutation_admissions_turn_fk_idx
ON sandbox_workspace_mutation_admissions (workspace_id, turn_id)
WHERE turn_id IS NOT NULL;
