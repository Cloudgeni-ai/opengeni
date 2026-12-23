-- deployment-mode: rolling
-- A chat an automation worked in can be deleted once its runs have finished.
--
-- 1994 let a finished run outlive its deleted chat, but such a chat still could
-- not be deleted, because two more things name it:
--
-- 1. The update that delivered a run and the turn that worked on it.
--    fence_scheduled_occurrence_evidence_delete, the function behind both
--    delete triggers, refused every delete of such a row while its workspace
--    exists. Deleting the chat cascades to both, so it failed with 42501.
--
--    It now lets a row go with its chat: the delete comes from a foreign key
--    (trigger depth 2 or more), the chat no longer exists, and the run has
--    finished (succeeded, failed or skipped, which are final). A direct delete
--    of an update or a turn enters at depth 1 and is refused as before. The
--    depth is tested, not only the missing chat, because an owner bound by row
--    security sees no chats outside a tenant's scope. A chat whose run is still
--    queued or dispatched is refused here and by the run fence (1994).
--
-- 2. The receipt of an automation that keeps using one chat
--    (scheduled_task_reusable_connection_materializations). Its foreign key to
--    the chat is checked at commit and failed with 23503. The receipt only
--    binds later runs to that chat, so it has no use without it.
--
--    fence_scheduled_task_run_connection_session_identity, which admits
--    clearing a run's deleted chat since 1994, now removes that run's receipt
--    at the same time. This takes no lock on sessions, which a second foreign
--    key with ON DELETE CASCADE would.
--
-- The run itself stays, with its status, error and times. Signatures, owners,
-- privileges, search_path, triggers and the owner check 1968 put first stay.
--
-- Rolling: the previous release deletes chats through the same statement and
-- gains the same behaviour. Rerunning changes nothing.
--
-- Rollback: a new migration that removes the two additions. Chats deleted in
-- between stay deleted.
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
  definition text;
  anchor constant text := $old$  IF OLD.scheduled_task_run_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM workspaces workspace_value WHERE workspace_value.id = OLD.workspace_id
    )
$old$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.fence_scheduled_occurrence_evidence_delete()',
    pg_catalog.current_schema())::regprocedure);
  IF pg_catalog.strpos(definition, '-- 2173: a deleted chat') > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, anchor), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'deleted chat evidence migration: evidence fence definition drift'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.replace(definition, anchor, $new$  -- 2173: a deleted chat takes the evidence of its finished runs with it.
  IF OLD.scheduled_task_run_id IS NOT NULL
    AND (
      pg_catalog.pg_trigger_depth() < 2
      OR EXISTS (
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
  EXECUTE definition;
END
$migration$;

DO $migration$
DECLARE
  definition text;
  anchor constant text := $old$            WHERE workspace_value.id = OLD.workspace_id
          ))
      THEN
        RETURN NEW;
$old$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.fence_scheduled_task_run_connection_session_identity()',
    pg_catalog.current_schema())::regprocedure);
  IF pg_catalog.strpos(definition, '-- 2173: a deleted chat') > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, anchor), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'deleted chat evidence migration: run fence definition drift'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.replace(definition, anchor, $new$            WHERE workspace_value.id = OLD.workspace_id
          ))
      THEN
        -- 2173: a deleted chat takes the receipt that bound later runs to it.
        DELETE FROM scheduled_task_reusable_connection_materializations receipt
        WHERE receipt.run_id = OLD.id AND receipt.session_id = OLD.session_id;
        RETURN NEW;
$new$);
  EXECUTE definition;
END
$migration$;
