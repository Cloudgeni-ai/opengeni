-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: DROP TRIGGER takes ACCESS EXCLUSIVE on sessions anyway; taking it first keeps every later statement on sessions from upgrading a weaker lock behind live writers
-- contract-step: 1860 (#8518). The trigger and its function forgot a row's set when a binary that predates 1860 wrote inline folders alone; the pinned previous release contains 1860 and always writes the set's digest in the same statement as the folders, so it never fires the trigger.
-- Session Skill sets, contract step (docs/session-storage-lifecycle.md,
-- "Session Skill sets"). Migration 1860 stored every session's Skill folders
-- once per workspace in session_skill_sets and kept writing the same folders
-- inline in sessions.skills for binaries that predated it. Every release that
-- can still run now has 1860 (the pinned previous production release does),
-- reads the set first and writes the set together with its digest, so the
-- inline copy is never read for a row that names a set. This release stops
-- writing it, and 2031 moves every existing row to a set.
--
-- * The 1860 trigger that forgot a row's set when a pre-1860 binary changed
--   only the inline folders goes: no such binary can run, and clearing an
--   inline copy (which leaves the digest) must not forget the set.
-- * A new trigger clears the inline copy whenever a row names a set. The
--   previous release still writes both in one statement; its copy is dropped
--   as it is written, so rows it creates during the rollout need no second
--   backfill. A row that names a set is read from the set, so this loses
--   nothing.
-- * The scheduled-run identity fence compared the generated chat's inline
--   folders with the task's; it now compares the folders the chat carries
--   (its set, or its inline value when it names none), which is what it
--   compared while both were written.
-- * 2031's batches read and write sessions and session_skill_sets as the
--   migration owner, which FORCE RLS otherwise binds to the workspace
--   policy. Owner-only policy arms, open only under the transaction-local
--   setting migrate.ts sets for that file, let them: this file creates the
--   one on sessions and 2030 the one on session_skill_sets, one table's
--   policies per transaction; 2032 and 2033 drop them.
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS sessions_skill_set_stale_v1 ON sessions;
DROP FUNCTION IF EXISTS opengeni_private.forget_stale_session_skill_set_v1();

CREATE FUNCTION opengeni_private.clear_inline_session_skills_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp
AS $clear$
BEGIN
  NEW.skills := '[]'::jsonb;
  RETURN NEW;
END
$clear$;
-- Trigger functions fire without EXECUTE; nobody calls this one directly.
REVOKE ALL ON FUNCTION opengeni_private.clear_inline_session_skills_v1() FROM PUBLIC;

CREATE TRIGGER sessions_skill_set_inline_cleared_v1
  BEFORE INSERT OR UPDATE OF skills, skill_set_digest ON sessions
  FOR EACH ROW
  WHEN (NEW.skill_set_digest IS NOT NULL AND NEW.skills <> '[]'::jsonb)
  EXECUTE FUNCTION opengeni_private.clear_inline_session_skills_v1();

CREATE POLICY sessions_inline_skills_backfill ON sessions
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.sessions_inline_skills_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.sessions_inline_skills_backfill', true) = '1'
  );

DO $fence$
DECLARE
  definition text;
  anchor constant text := $a$OR session_row.skills IS DISTINCT FROM
              coalesce(task_snapshot -> 'agentConfig' -> 'skills', '[]'::jsonb)$a$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.fence_scheduled_task_run_connection_session_identity()',
    pg_catalog.current_schema())::regprocedure);
  IF (pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, anchor, '')))
    <> pg_catalog.length(anchor)
  THEN
    RAISE EXCEPTION '2029 scheduled generated session fence drift'
      USING ERRCODE = '55000';
  END IF;
  definition := pg_catalog.replace(definition, anchor, $r$OR coalesce((SELECT skill_set.skills FROM session_skill_sets skill_set
                WHERE skill_set.workspace_id = session_row.workspace_id
                  AND skill_set.digest = session_row.skill_set_digest),
                session_row.skills) IS DISTINCT FROM
              coalesce(task_snapshot -> 'agentConfig' -> 'skills', '[]'::jsonb)$r$);
  EXECUTE definition;
END
$fence$;
