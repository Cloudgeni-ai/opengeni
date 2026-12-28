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
--    It now lets a row go with its chat: the delete comes from a foreign key,
--    the chat no longer exists, and the run has finished (succeeded, failed or
--    skipped, which are final). A foreign key's delete enters at trigger depth
--    2 or more, and PostgreSQL runs it without row security on the owner's own
--    tables. Both are tested: a direct delete enters at depth 1, and one made
--    by another trigger still has row security, under which an owner bound by
--    it could miss a chat that exists. Both are refused as before. A chat
--    whose run is still queued or dispatched is refused here and by the run
--    fence (1994).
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
-- The run itself stays, with its status, error and times. It must also stay
-- hidden from whoever could not open the chat. session_visibility_isolation
-- shows a run without a chat to the whole workspace, so deleting an Only me
-- chat would have shown its runs to everyone:
--
-- 3. The run fence records which chat a run lost, in the new column
--    scheduled_task_runs.deleted_session_id, and lets no other update change
--    it. The policy shows such a run only to those who can see that
--    chat's deletion record (deleted_sessions, 1871), which keeps the audience
--    the chat had when it was deleted, whether it was private from the start
--    or made private later. A run whose chat left no record is hidden. The
--    system's own reads, which name no person, see these runs as before, so a
--    one-time schedule still counts as used. A run that never had a chat is
--    visible as before, and a run with a chat takes the same path as before.
--
-- 4. The same goes for the automation, whose policy hides it through the chat
--    it continues (reusable_session_id). Deleting the chat clears that column,
--    which would have shown the automation's name and prompt to everyone. The
--    new trigger scheduled_task_deleted_chat_audience makes the automation Only
--    me for its own owner in the same statement, unless the chat's deletion
--    record says the workspace could see it. An automation without an owner
--    is then hidden from every person; scheduled_tasks_visibility_check now
--    admits that, for an automation without a chat.
--
-- Signatures, owners, privileges, search_path, triggers and the owner check
-- 1968 put first stay.
--
-- Locks: ACCESS EXCLUSIVE on scheduled_task_runs, for a nullable column without
-- a default and a policy change, and on scheduled_tasks, for the trigger and a
-- check that only got wider (NOT VALID, so no row is read). No row is written.
--
-- Rolling: the previous release deletes chats through the same statement,
-- writes the same deletion record, and gains the same behaviour. Its queries
-- name their columns, and it reads an Only me automation as such, with or
-- without an owner. Rerunning changes nothing.
--
-- Rollback: a new migration that removes the additions. Chats deleted in
-- between stay deleted.
ALTER TABLE scheduled_task_runs ADD COLUMN IF NOT EXISTS deleted_session_id uuid;
COMMENT ON COLUMN scheduled_task_runs.deleted_session_id IS
  'The chat this run worked in, once that chat was deleted. Its deleted_sessions record decides who may see the run.';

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
      OR pg_catalog.row_security_active('sessions'::regclass)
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
  identity_anchor constant text := $old$      IF NEW.id IS DISTINCT FROM OLD.id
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
        NEW.deleted_session_id := OLD.session_id;
        RETURN NEW;
$new$);
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, identity_anchor), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION 'deleted chat evidence migration: run fence definition drift'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.replace(definition, identity_anchor, $new$      IF NEW.id IS DISTINCT FROM OLD.id
        OR NEW.deleted_session_id IS DISTINCT FROM OLD.deleted_session_id
$new$);
  EXECUTE definition;
END
$migration$;

DO $migration$
DECLARE
  anchor constant text := '(session_id IS NULL)';
  clause constant text := '((session_id IS NULL) AND ((deleted_session_id IS NULL)'
    || ' OR (NULLIF(current_setting(''opengeni.subject_id''::text, true), ''''::text) IS NULL)'
    || ' OR (EXISTS ('
    || ' SELECT 1 FROM deleted_sessions deleted_row'
    || ' WHERE deleted_row.account_id = scheduled_task_runs.account_id'
    || ' AND deleted_row.workspace_id = scheduled_task_runs.workspace_id'
    || ' AND deleted_row.session_id = scheduled_task_runs.deleted_session_id))))';
  policy record;
BEGIN
  SELECT pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS qual,
    pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS with_check
  INTO STRICT policy
  FROM pg_catalog.pg_policy pol
  WHERE pol.polrelid = 'scheduled_task_runs'::regclass
    AND pol.polname = 'session_visibility_isolation';
  IF pg_catalog.strpos(policy.qual || policy.with_check, 'deleted_session_id') > 0 THEN
    RETURN;
  END IF;
  EXECUTE pg_catalog.format(
    'ALTER POLICY session_visibility_isolation ON scheduled_task_runs USING (%s) WITH CHECK (%s)',
    pg_catalog.replace(policy.qual, anchor, clause),
    pg_catalog.replace(policy.with_check, anchor, clause));
END
$migration$;

-- A policy this did not reach, because it reads differently on this install,
-- would show the runs of deleted Only me chats without anyone noticing.
DO $verify$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy pol
    WHERE pol.polrelid = 'scheduled_task_runs'::regclass
      AND pol.polname = 'session_visibility_isolation'
      AND pg_catalog.strpos(
        pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), 'deleted_session_id') > 0
      AND pg_catalog.strpos(
        pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), 'deleted_session_id') > 0
  ) THEN
    RAISE EXCEPTION 'deleted chat evidence migration: run visibility policy drift'
      USING ERRCODE = '55000';
  END IF;
END
$verify$;

ALTER TABLE scheduled_tasks DROP CONSTRAINT IF EXISTS scheduled_tasks_visibility_check;
ALTER TABLE scheduled_tasks ADD CONSTRAINT scheduled_tasks_visibility_check CHECK (
  visibility IN ('workspace_shared', 'user_private')
  AND (
    visibility = 'workspace_shared'
    OR owner_subject_id IS NOT NULL
    OR reusable_session_id IS NULL
  )) NOT VALID;

DO $migration$
BEGIN
  -- The foreign key's update runs without row security. Any other update that
  -- leaves the chat finds it: whoever sees an automation through its chat also
  -- sees the chat. A chat or record that is missed hides the automation, and
  -- never shows it.
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION {{schema}}.hide_scheduled_task_of_deleted_private_chat()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM {{schema}}.sessions session_value
      WHERE session_value.id = OLD.reusable_session_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM {{schema}}.deleted_sessions deleted_row
      WHERE deleted_row.workspace_id = OLD.workspace_id
        AND deleted_row.session_id = OLD.reusable_session_id
        AND deleted_row.visibility = 'workspace_shared'
    )
  THEN
    NEW.visibility := 'user_private';
  END IF;
  RETURN NEW;
END
$body$
$definition$, '{{schema}}', pg_catalog.quote_ident(pg_catalog.current_schema()));
END
$migration$;
REVOKE ALL ON FUNCTION hide_scheduled_task_of_deleted_private_chat() FROM PUBLIC;
DROP TRIGGER IF EXISTS scheduled_task_deleted_chat_audience ON scheduled_tasks;
CREATE TRIGGER scheduled_task_deleted_chat_audience
  BEFORE UPDATE OF reusable_session_id ON scheduled_tasks FOR EACH ROW
  WHEN (OLD.reusable_session_id IS NOT NULL AND NEW.reusable_session_id IS NULL)
  EXECUTE FUNCTION hide_scheduled_task_of_deleted_private_chat();
