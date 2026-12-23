-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
-- The order in which a workspace's kept images leave when its quota is full:
-- by expiry, and one without an expiry as if it expired 30 days after it was
-- ready. The 30 days are counted in UTC so that the expression is immutable.
-- `make_room_for_retained_screenshot` (2163) reads exactly this expression.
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
