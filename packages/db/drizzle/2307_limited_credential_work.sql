-- deployment-mode: rolling
-- Records on a schedule and on a voice call that a credential limited to
-- selected workspaces changed or used it, so the work that follows keeps that
-- limit. Null means no. A schedule's mark is not part of what it executes, so
-- it stays out of the execution digest and the authority revision.
ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE session_realtime_modes ADD COLUMN IF NOT EXISTS limited_credential boolean;

DO $migration$
DECLARE
  routine text;
  expected integer;
  definition text;
  anchor text := $a$'steers_any_turn'$a$;
BEGIN
  FOR routine, expected IN
    SELECT routines.name, routines.anchors FROM (VALUES
      ('scheduled_task_execution_digest(scheduled_tasks)', 1),
      ('set_scheduled_task_execution_digest()', 1),
      ('scheduled_task_execution_state(scheduled_tasks)', 1),
      ('fence_scheduled_task_personal_resource_execution_update()', 2)
    ) AS routines(name, anchors)
  LOOP
    definition := pg_catalog.pg_get_functiondef(
      pg_catalog.format('%I.%s', pg_catalog.current_schema(), routine)::regprocedure
    );
    IF strpos(definition, $a$'limited_credential'$a$) > 0 THEN
      CONTINUE;
    END IF;
    IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> expected THEN
      RAISE EXCEPTION '2307 scheduled task execution exclusion drift in %', routine
        USING ERRCODE = '55000';
    END IF;
    EXECUTE replace(definition, anchor, anchor || $a$, 'limited_credential'$a$);
  END LOOP;
END
$migration$;
