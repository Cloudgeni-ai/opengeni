-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS vault_item_chat_origins_account_idx
ON vault_item_chat_origins (account_id);
