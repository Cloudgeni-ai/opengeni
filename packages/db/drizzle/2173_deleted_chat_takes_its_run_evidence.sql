-- deployment-mode: rolling
-- A chat an automation worked in can be deleted once its runs have finished.
--
-- 1994 let a finished run outlive its deleted chat, but such a chat still could
-- not be deleted. The update that delivered a run and the turn that worked on
-- it name the run (scheduled_task_run_id), and one trigger function,
-- fence_scheduled_occurrence_evidence_delete, refuses every delete of such a
-- row while its workspace exists. The delete of the chat cascades to both, so
-- it failed with 42501 and the API answered 409 with an unrelated reason.
--
-- The function now lets a row go when its chat no longer exists (a cascade
-- from the chat, which is deleted first) and its run has finished
-- (succeeded, failed or skipped, which are final). Everything else is refused
-- as before: deleting an update or a turn while its chat exists, and deleting
-- a chat whose run is still queued or dispatched. The run itself stays, with
-- its status, error and times; 1994's foreign key clears its session_id.
--
-- Only this condition is added to the body on both triggers
-- (scheduled_system_update_evidence_delete_immutable and
-- scheduled_turn_evidence_delete_immutable). Signature, owner, privileges,
-- search_path and the owner check 1968 put first stay.
--
-- Rolling: the previous release deletes chats through the same statement and
-- gains the same behaviour. Rerunning changes nothing.
--
-- Rollback: a new migration that removes the added condition. Chats deleted
-- in between stay deleted.
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.fence_scheduled_occurrence_evidence_delete()',
    pg_catalog.current_schema())::regprocedure);
  anchor constant text := $old$  IF OLD.scheduled_task_run_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM workspaces workspace_value WHERE workspace_value.id = OLD.workspace_id
    )
$old$;
BEGIN
  IF pg_catalog.strpos(definition, '-- 2173: a deleted chat') > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, anchor), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'deleted chat evidence migration: evidence fence definition drift'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.replace(definition, anchor, $new$  -- 2173: a deleted chat takes the evidence of its finished runs with it.
  IF OLD.scheduled_task_run_id IS NOT NULL
    AND (
      EXISTS (
        SELECT 1 FROM sessions session_value WHERE session_value.id = OLD.session_id
      )
      OR EXISTS (
        SELECT 1 FROM scheduled_task_runs run_value
        WHERE run_value.id = OLD.scheduled_task_run_id
          AND run_value.status NOT IN ('succeeded', 'failed', 'skipped')
      )
    )
    AND EXISTS (
      SELECT 1 FROM workspaces workspace_value WHERE workspace_value.id = OLD.workspace_id
    )
$new$);
END
$migration$;
