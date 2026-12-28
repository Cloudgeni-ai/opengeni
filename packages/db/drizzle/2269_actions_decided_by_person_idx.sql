-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS connector_action_requests_decided_by_idx
ON connector_action_requests (workspace_id, decision_by_subject_id, decided_at DESC)
WHERE decision_by_subject_id IS NOT NULL;
