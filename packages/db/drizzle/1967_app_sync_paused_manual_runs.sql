-- deployment-mode: rolling
-- A person can run an app data sync now while it is paused, to try it before
-- turning it on (app_sync_run, the app's sync page, and every sync an app
-- install adds, which arrives paused). The executor already runs such a
-- manual run and skips scheduled or event runs of a paused sync. The run
-- admission trigger refused the run's row instead: it required an active task
-- for every run, so each run-now of a paused sync failed with 42501 ("caller
-- is not allowed") before anything ran.
--
-- Admit a manual run of a paused task when the run carries no agent
-- execution (action_kind other than agent_turn). Everything else stays:
-- agent runs and scheduled, event, retry or repair runs still need an active
-- task; deleted tasks and an action kind that differs from the task's are
-- still refused; non-agent runs still can't carry agent execution truth.
-- Run-now of a paused automation or knowledge sync is refused earlier in the
-- application, as before. Old and new binaries insert the same rows, so the
-- previous release is unaffected. Only this condition of the routine body
-- changes; its signature, owner, privileges, search_path and row lock stay.
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
  definition text;
  lifecycle_anchor constant text := $old$      IF task_row.status <> 'active'
        OR task_row.deleted_at IS NOT NULL
        OR NEW.action_kind IS DISTINCT FROM task_row.action ->> 'kind'
      THEN RAISE EXCEPTION 'scheduled run action or task lifecycle changed during admission'
$old$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.admit_scheduled_agent_run_execution()',
    pg_catalog.current_schema())::regprocedure);
  IF (length(definition) - length(replace(definition, lifecycle_anchor, ''))) <> length(lifecycle_anchor) THEN
    RAISE EXCEPTION 'app sync paused manual runs migration: admission definition drift'
      USING ERRCODE = '55000';
  END IF;
  definition := replace(definition, lifecycle_anchor, $new$      IF (task_row.status <> 'active'
          AND NOT (NEW.trigger_type = 'manual' AND NEW.action_kind <> 'agent_turn'))
        OR task_row.deleted_at IS NOT NULL
        OR NEW.action_kind IS DISTINCT FROM task_row.action ->> 'kind'
      THEN RAISE EXCEPTION 'scheduled run action or task lifecycle changed during admission'
$new$);
  EXECUTE definition;
END
$migration$;
