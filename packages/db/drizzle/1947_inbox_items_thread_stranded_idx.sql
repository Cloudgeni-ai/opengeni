-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS inbox_items_thread_stranded_idx
ON opengeni_private.inbox_items (account_id, recipient_subject_id, thread_key)
WHERE thread_key IS NOT NULL AND superseded_by_item_id IS NULL
  AND status <> 'open' AND thread_alerted_version IS NOT NULL;
