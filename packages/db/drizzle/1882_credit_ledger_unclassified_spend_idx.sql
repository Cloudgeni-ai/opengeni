-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_unclassified_spend_idx
ON credit_ledger_entries (account_id, workspace_id, id)
WHERE spend_source IS NULL AND amount_micros < 0;
