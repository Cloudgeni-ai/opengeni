-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS recordings_call_realtime_uq
ON recordings (workspace_id, realtime_id)
WHERE purpose = 'call' AND realtime_id IS NOT NULL;
