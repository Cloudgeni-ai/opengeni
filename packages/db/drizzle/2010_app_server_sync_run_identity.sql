-- deployment-mode: rolling
-- Previous writers and attempts without a sync have no correlation id. Do not
-- infer historical links from timestamps or couple the two retention windows.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';
ALTER TABLE app_server_runs ADD COLUMN sync_run_id uuid;
COMMENT ON COLUMN app_server_runs.sync_run_id IS 'Originating sync run, stable across attempts. The primary key identifies one execution.';
