-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS session_events_notification_origin_backfill_idx
ON session_events (id)
WHERE type IN ('session.notification.posted', 'session.notification.withdrawn')
  AND (payload -> 'origin') IS NULL;
