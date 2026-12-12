-- deployment-mode: rolling
-- A chat an automation run started can be deleted; the run stays in the
-- automation's history without it.
--
-- Every chat an automation starts or reuses is named by its run
-- (scheduled_task_runs.session_id, foreign key
-- scheduled_task_runs_session_id_fkey, NO ACTION, checked at commit).
-- Deleting such a chat failed that check (23503), so deleteSessionTreeIfQuiescent
-- answered externally_referenced and the API refused with 409 ("archive it
-- instead"), however long ago the run finished. The run fence
-- (fence_scheduled_task_run_connection_session_identity) also keeps a run's
-- session identity immutable once set, so nothing could drop the link.
--
-- 1. A second foreign key on the same column sets session_id to NULL when
--    the chat is deleted, as for a run that never had a chat, so the run's
--    history, counts and producer key stay. Referential actions run whatever
--    the deleting role may see or write, for every path that deletes a
--    session (a root's children through the cascade too). The NO ACTION key
--    stays: at commit it finds the run already detached, and dropping it
--    would take ACCESS EXCLUSIVE on sessions for nothing. Added NOT VALID:
--    every existing row already satisfies the NO ACTION key; 1995 validates.
--    Adding it takes SHARE ROW EXCLUSIVE on scheduled_task_runs and sessions
--    for a catalog-only change, in 300 ms attempts retried with jitter, as
--    1666 does for its sessions trigger.
-- 2. The run fence admits exactly that change: the only column that changes
--    is session_id, to NULL; the session it named no longer exists; and the
--    run has finished (succeeded, failed or skipped) or its workspace is
--    being deleted with it. Any other change of a set session_id is still
--    refused, so deleting a chat whose run is still queued or dispatched
--    fails as before (deleteSessionTreeIfQuiescent reports it as a chat at
--    work first). Only this condition is added to the fence body; its
--    signature, owner, privileges, search_path and triggers stay.
--
-- Rolling: the previous release deletes chats through the same statement and
-- gains the same behaviour; nothing it reads changes shape, and its readers
-- already show a run without a chat (skipped and refused runs have none).
-- Rerunning changes nothing.
DO $migration$
DECLARE
  definition text;
  anchor constant text := $old$      session_row record;
    BEGIN
      IF NEW.id IS DISTINCT FROM OLD.id
$old$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.fence_scheduled_task_run_connection_session_identity()',
    pg_catalog.current_schema())::regprocedure);
  IF pg_catalog.strpos(definition, '-- 1994: a deleted chat leaves its run') > 0 THEN
    RETURN;
  END IF;
  IF (pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
    <> pg_catalog.length(anchor)
  THEN
    RAISE EXCEPTION 'deleted chat runs migration: run fence definition drift'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.replace(definition, anchor, $new$      session_row record;
    BEGIN
      -- 1994: a deleted chat leaves its run, which keeps everything else.
      IF OLD.session_id IS NOT NULL AND NEW.session_id IS NULL
        AND to_jsonb(NEW) - 'session_id' = to_jsonb(OLD) - 'session_id'
        AND NOT EXISTS (
          SELECT 1 FROM sessions session_value WHERE session_value.id = OLD.session_id
        )
        AND (OLD.status IN ('succeeded', 'failed', 'skipped')
          OR NOT EXISTS (
            SELECT 1 FROM workspaces workspace_value
            WHERE workspace_value.id = OLD.workspace_id
          ))
      THEN
        RETURN NEW;
      END IF;
      IF NEW.id IS DISTINCT FROM OLD.id
$new$);
  EXECUTE definition;
END
$migration$;

DO $migration$
DECLARE previous_lock_timeout constant text := pg_catalog.current_setting('lock_timeout');
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint constraint_value
    WHERE constraint_value.conrelid = 'scheduled_task_runs'::regclass
      AND constraint_value.conname = 'scheduled_task_runs_session_id_set_null_fkey'
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      ALTER TABLE scheduled_task_runs
        ADD CONSTRAINT scheduled_task_runs_session_id_set_null_fkey
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
        DEFERRABLE INITIALLY DEFERRED NOT VALID;
      PERFORM pg_catalog.set_config('lock_timeout', previous_lock_timeout, true);
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      PERFORM pg_catalog.pg_sleep(0.05 + pg_catalog.random() * 0.25);
    END;
  END LOOP;
  RAISE EXCEPTION 'deleted chat runs: sessions stayed busy' USING ERRCODE = 'lock_not_available';
END
$migration$;
