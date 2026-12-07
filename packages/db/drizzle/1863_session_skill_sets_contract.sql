-- deployment-mode: rolling
-- contract-step: the release with 1860 (session Skill sets) wrote every
--   session's folders to its set as well as inline, and read the set first.
--   From this release on sessions keep no inline copy, so the two database
--   checks that compared `sessions.skills` read the session's set instead.
--   Both accept rows written either way, so the previous release, which
--   still writes both, is unaffected. Routines and one policy change; no
--   rows are read or written.
--
-- 1. The scheduled-run identity fence (1116) requires a chat a scheduled task
--    starts to carry exactly the task's Skills. A row naming a set compares
--    the set's digest with the digest of the task's Skills (the same SHA-256
--    of the jsonb text that keys `session_skill_sets`); a row without a set
--    compares its inline value as before.
-- 2. The meeting summary shape guard (1005) also refuses a change of
--    `skill_set_digest`, as it refuses a change of `skills`.
-- 3. The session authority write guard admits a meeting summary session only
--    without Skills: no inline folders, as before, and no set.
-- 4. An owner-only policy arm, active only while the transaction-local
--    `opengeni.session_skill_set_backfill_v1` is '1', lets 1865 (run by the
--    migration owner, whom FORCE row-level security binds) find and update
--    the sessions it moves. The batched-backfill runner sets it for 1865's
--    transactions alone; nothing else sets it, so the application roles are
--    never affected.
-- 5. 1860's trigger that forgot a session's set when a binary that predates
--    sets rewrote `sessions.skills` alone is dropped: the previous release
--    always writes both, and from this release on, clearing the inline copy
--    while keeping the set is exactly what writers and 1865 do.
SET LOCAL lock_timeout = '5s';

DROP TRIGGER sessions_skill_set_stale_v1 ON sessions;
DROP FUNCTION opengeni_private.forget_stale_session_skill_set_v1();

CREATE POLICY sessions_skill_set_backfill_v1 ON sessions
  USING (
    CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND current_setting('opengeni.session_skill_set_backfill_v1', true) = '1')
  WITH CHECK (
    CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND current_setting('opengeni.session_skill_set_backfill_v1', true) = '1');

DO $migration$
DECLARE
  definition text;
  skills_anchor text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.fence_scheduled_task_run_connection_session_identity()',
    pg_catalog.current_schema())::regprocedure);
  IF strpos(definition, 'session_row.skill_set_digest') = 0 THEN
    -- The skills clause is matched once, whitespace-tolerant, then replaced as text.
    skills_anchor := (pg_catalog.regexp_match(definition,
      'OR session_row\.skills IS DISTINCT FROM\s+coalesce\(task_snapshot -> ''agentConfig'' -> ''skills'', ''\[\]''::jsonb\)'))[1];
    IF skills_anchor IS NULL
      OR (length(definition) - length(replace(definition, skills_anchor, ''))) / length(skills_anchor) <> 1
    THEN
      RAISE EXCEPTION '1863 scheduled generated session fence drift'
        USING ERRCODE = '55000';
    END IF;
    -- Parenthesized: PL/pgSQL ends an IF condition at the first THEN outside
    -- parentheses.
    definition := replace(definition, skills_anchor, $a$OR (CASE
              WHEN session_row.skill_set_digest IS NULL THEN session_row.skills IS DISTINCT FROM
                coalesce(task_snapshot -> 'agentConfig' -> 'skills', '[]'::jsonb)
              ELSE session_row.skill_set_digest IS DISTINCT FROM pg_catalog.encode(pg_catalog.sha256(
                pg_catalog.convert_to((task_snapshot -> 'agentConfig' -> 'skills')::text, 'UTF8')), 'hex')
            END)$a$);
    EXECUTE definition;
  END IF;

  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.guard_meeting_summary_session_shape()', pg_catalog.current_schema())::regprocedure);
  IF strpos(definition, 'NEW.skill_set_digest') = 0 THEN
    IF (length(definition) - length(replace(definition, 'NEW.skills, ', ''))) / length('NEW.skills, ') <> 1
      OR (length(definition) - length(replace(definition, 'OLD.skills, ', ''))) / length('OLD.skills, ') <> 1
    THEN
      RAISE EXCEPTION '1863 meeting summary shape guard drift' USING ERRCODE = '55000';
    END IF;
    definition := replace(definition, 'NEW.skills, ', 'NEW.skills, NEW.skill_set_digest, ');
    definition := replace(definition, 'OLD.skills, ', 'OLD.skills, OLD.skill_set_digest, ');
    EXECUTE definition;
  END IF;

  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.guard_session_authority_write()', pg_catalog.current_schema())::regprocedure);
  IF strpos(definition, 'NEW.skill_set_digest') = 0 THEN
    IF (length(definition) - length(replace(definition, $a$AND NEW.skills='[]'::jsonb$a$, '')))
      / length($a$AND NEW.skills='[]'::jsonb$a$) <> 1
    THEN
      RAISE EXCEPTION '1863 session authority write guard drift' USING ERRCODE = '55000';
    END IF;
    definition := replace(definition, $a$AND NEW.skills='[]'::jsonb$a$,
      $a$AND NEW.skills='[]'::jsonb AND NEW.skill_set_digest IS NULL$a$);
    EXECUTE definition;
  END IF;
END
$migration$;
