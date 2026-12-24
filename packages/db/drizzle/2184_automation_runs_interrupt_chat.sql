-- deployment-mode: rolling
--
-- An automation that continues a chat may ask to interrupt it: a run then
-- reaches the chat at its next model step whoever started the running turn,
-- like an agent's session_steer. Without this, `steer` only takes over from
-- the automation's own earlier run, and that stays the default.
--
-- The task keeps overlap_policy 'steer' and gets a flag beside it, so an older
-- worker or API reads such a task as plain 'steer' (the run waits for the
-- turn, nothing fails) and its edits leave the flag alone.
--
-- The run records what was decided when it was dispatched: 'interrupts', or why
-- it waits like 'steer' instead. Null for every other run and for runs an older
-- worker dispatched. Both columns are metadata-only changes: a constant
-- default and a nullable column rewrite nothing.
ALTER TABLE scheduled_tasks
  ADD COLUMN IF NOT EXISTS steers_any_turn boolean NOT NULL DEFAULT false;

ALTER TABLE scheduled_task_runs
  ADD COLUMN IF NOT EXISTS steer_outcome text;

-- The flag is not part of a task's execution: adding it must not change any
-- stored execution digest, and changing it must not leave a personal-resource
-- task without an authority snapshot. Each routine's exclusion list gains the
-- column in place, after 1128's billing_origin, so the rest of the current
-- body is kept. Rerunning is a no-op.
DO $migration$
DECLARE
  routine text;
  expected integer;
  definition text;
  anchor text := $a$'billing_origin'$a$;
BEGIN
  FOR routine, expected IN
    SELECT routines.name, routines.anchors FROM (VALUES
      ('scheduled_task_execution_digest(scheduled_tasks)', 1),
      ('set_scheduled_task_execution_digest()', 1),
      ('scheduled_task_execution_state(scheduled_tasks)', 1),
      ('fence_scheduled_task_personal_resource_execution_update()', 2)
    ) AS routines(name, anchors)
  LOOP
    definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
      '%I.%s', pg_catalog.current_schema(), routine)::regprocedure);
    IF strpos(definition, $a$'steers_any_turn'$a$) > 0 THEN
      CONTINUE;
    END IF;
    IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> expected
    THEN
      RAISE EXCEPTION '2184 scheduled task execution exclusion drift in %', routine
        USING ERRCODE = '55000';
    END IF;
    EXECUTE replace(definition, anchor, anchor || $a$, 'steers_any_turn'$a$);
  END LOOP;
END
$migration$;
