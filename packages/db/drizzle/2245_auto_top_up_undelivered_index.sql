-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_auto_top_up_undelivered
ON billing_auto_top_up_operations (account_id)
WHERE state <> 'pending' AND notification_delivered_at IS NULL;
