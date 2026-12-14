-- deployment-mode: rolling
-- Validates the foreign key 1994 added NOT VALID. Every existing row already
-- satisfies the NO ACTION key on the same column. VALIDATE takes SHARE UPDATE
-- EXCLUSIVE on scheduled_task_runs and ROW SHARE on sessions, so reads and
-- writes continue during the scan.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';

ALTER TABLE scheduled_task_runs VALIDATE CONSTRAINT scheduled_task_runs_session_id_set_null_fkey;
