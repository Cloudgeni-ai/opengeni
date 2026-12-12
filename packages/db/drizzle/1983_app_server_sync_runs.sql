-- deployment-mode: rolling
-- An app data sync can run its app's own server code on its schedule
-- (docs/app-sync.md), recorded as an app server run with trigger 'sync'.
-- The check gains that value; 'request' and 'manual' stay as they were.
--
-- Rolling: the previous release writes only 'request' and 'manual', which
-- both checks accept, and reads the trigger as text. The new check is added
-- NOT VALID in a short transaction (new rows are checked at once), with the
-- runner's lock timeout and retries; 1984 validates the existing rows
-- without blocking writes.
SET LOCAL statement_timeout = '1min';

ALTER TABLE app_server_runs DROP CONSTRAINT app_server_runs_trigger_check;
ALTER TABLE app_server_runs
  ADD CONSTRAINT app_server_runs_trigger_check
  CHECK (trigger IN ('request', 'manual', 'sync')) NOT VALID;
