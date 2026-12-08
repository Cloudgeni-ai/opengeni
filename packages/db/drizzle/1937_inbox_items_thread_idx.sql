-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS inbox_items_thread_idx
ON opengeni_private.inbox_items (account_id, recipient_subject_id, thread_key, created_at DESC)
WHERE thread_key IS NOT NULL AND superseded_by_item_id IS NOT NULL;
