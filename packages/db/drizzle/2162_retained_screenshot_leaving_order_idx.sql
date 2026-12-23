-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS retained_screenshot_artifacts_workspace_leaving_idx
ON retained_screenshot_artifacts (
  workspace_id,
  (coalesce(
    retention_expires_at,
    (coalesce(ready_at, created_at) AT TIME ZONE 'UTC' + interval '30 days') AT TIME ZONE 'UTC'
  )),
  artifact_id
)
WHERE status = 'ready';
