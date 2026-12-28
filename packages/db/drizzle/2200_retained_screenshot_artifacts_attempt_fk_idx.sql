-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS retained_screenshot_artifacts_attempt_fk_idx
ON retained_screenshot_artifacts (attempt_id)
WHERE attempt_id IS NOT NULL;
