-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS event_sources_slack_personal_owner_uq
ON event_sources USING btree (workspace_id, owner_subject_id, external_key)
WHERE kind = 'slack_personal';
