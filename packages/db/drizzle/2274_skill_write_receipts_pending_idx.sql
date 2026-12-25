-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS skill_write_receipts_pending_idx
ON skill_write_receipts (workspace_id, (receipt->>'skillId'))
WHERE receipt->>'outcome' = 'pending';
