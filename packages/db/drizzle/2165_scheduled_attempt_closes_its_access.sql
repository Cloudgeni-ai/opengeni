-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: one narrow row per scheduled attempt ever started, all of finished transactions that no request reads or waits for, removed by one short scan
-- validate_scheduled_task_attempt_personal_resources opens an access to compare
-- what a scheduled attempt was admitted with, and returned without closing it
-- when the run has no personal environment. The access is good for that one
-- transaction only, so nobody could use what was left. One row stayed behind for
-- each such attempt. It now closes the access there too, and the rows go.
--
-- Owner, grants, trigger and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $attempt_match$
DECLARE
  routine constant regprocedure := pg_catalog.to_regprocedure(
    pg_catalog.quote_ident(pg_catalog.current_schema())
      || '.validate_scheduled_task_attempt_personal_resources()'
  );
  definition text;
  old_text constant text := $old$      AND capability_kind = 'resolve';
    RETURN NEW;
$old$;
  new_text constant text := $new$      AND capability_kind = 'resolve';
    DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
    WHERE backend_pid = pg_catalog.pg_backend_pid()
      AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
      AND capability_kind = 'attempt_match';
    RETURN NEW;
$new$;
BEGIN
  IF routine IS NULL THEN
    RAISE EXCEPTION 'validate_scheduled_task_attempt_personal_resources() is missing'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  -- Already changed: running this file again changes nothing.
  IF pg_catalog.strpos(definition, new_text) > 0 THEN RETURN; END IF;
  IF pg_catalog.length(definition)
    - pg_catalog.length(pg_catalog.replace(definition, old_text, ''))
    <> pg_catalog.length(old_text)
  THEN
    RAISE EXCEPTION 'validate_scheduled_task_attempt_personal_resources() is not the expected definition'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.replace(definition, old_text, new_text);
END
$attempt_match$;

-- A row is visible to another transaction only once its own has committed, and
-- then the access it stood for is over. An attempt being claimed right now keeps
-- its access: this statement cannot see that row.
DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
WHERE transaction_id IS DISTINCT FROM pg_catalog.pg_current_xact_id_if_assigned();
