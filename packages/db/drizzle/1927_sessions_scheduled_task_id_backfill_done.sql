-- deployment-mode: rolling
-- 1926's fill is complete: remove its owner-only policy and helper index. Both
-- drops only change the catalog.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS sessions_scheduled_task_id_backfill ON sessions;
DROP INDEX IF EXISTS sessions_scheduled_task_backfill_idx;
