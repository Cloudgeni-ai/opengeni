-- deployment-mode: rolling
-- Validates the trigger check 1983 added NOT VALID. Every existing row is
-- 'request' or 'manual', which it accepts. VALIDATE takes SHARE UPDATE
-- EXCLUSIVE, so reads and writes continue during the scan.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';

ALTER TABLE app_server_runs VALIDATE CONSTRAINT app_server_runs_trigger_check;
