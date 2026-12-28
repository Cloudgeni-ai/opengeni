-- deployment-mode: rolling
-- Recording a refused scheduled or event run checks that its automation has not
-- changed, under a lock on the automation's row. FOR UPDATE also waits for every
-- transaction that only refers to that row, such as a delivery queuing an event
-- for it. A claim that recorded a refusal while holding the automation's
-- settings row, and a delivery that waited for those settings, then waited for
-- each other until PostgreSQL ended one of them.
--
-- FOR NO KEY UPDATE still waits for, and holds back, every edit, pause and
-- delete of the automation. It no longer waits for rows that refer to it.
--
-- The replacement must match the guard exactly once, so a guard that another
-- migration changed at the same place stops this one instead of losing that
-- change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $refused_run_shares_task_key$
DECLARE
  routine regprocedure := pg_catalog.to_regprocedure(
    'opengeni_private.guard_scheduled_admission_refusal()'
  );
  old_text constant text := 'AND task.account_id = NEW.account_id FOR UPDATE;';
  new_text constant text := 'AND task.account_id = NEW.account_id FOR NO KEY UPDATE;';
  definition text;
BEGIN
  IF routine IS NULL THEN
    RAISE EXCEPTION 'guard_scheduled_admission_refusal is missing' USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  -- Already changed: running this file again changes nothing.
  IF pg_catalog.strpos(definition, new_text) > 0 THEN RETURN; END IF;
  IF pg_catalog.length(definition)
    - pg_catalog.length(pg_catalog.replace(definition, old_text, ''))
    <> pg_catalog.length(old_text)
  THEN
    RAISE EXCEPTION 'guard_scheduled_admission_refusal is not the expected definition'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.replace(definition, old_text, new_text);
END
$refused_run_shares_task_key$;
