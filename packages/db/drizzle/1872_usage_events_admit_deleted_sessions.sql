-- deployment-mode: rolling
-- Usage rows of a deleted chat pass usage_events' session visibility policies
-- through the chat's deletion record (1871). These policies admit a row that
-- names a session only while that session is visible; once the chat was
-- deleted, a model call still settling for it could neither write its usage
-- (INSERT), read it back (RETURNING, under SELECT) nor retry it (ON CONFLICT
-- DO UPDATE, under UPDATE). Each of the three now also admits the row when
-- this workspace deleted that session and the reader could see it:
-- deleted_sessions applies the chat's own audience. Rows of live sessions
-- are admitted exactly as before; the delete policy is unchanged.
--
-- One table, so ALTER POLICY holds ACCESS EXCLUSIVE on usage_events alone.
-- Each attempt waits at most 300 ms for the lock, so queries queued behind it
-- stall no longer than that; a busy table is retried after a short random
-- pause. Rerunning finds every policy extended and changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'usage_events'::regclass;
  deleted_clause constant text := 'EXISTS ( SELECT 1 FROM deleted_sessions deleted_row'
    || ' WHERE deleted_row.account_id = usage_events.account_id'
    || ' AND deleted_row.workspace_id = usage_events.workspace_id'
    || ' AND deleted_row.session_id = usage_events.session_id)';
  policy record;
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      FOR policy IN
        SELECT pol.polname,
          pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS qual,
          pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS with_check
        FROM pg_catalog.pg_policy pol
        WHERE pol.polrelid = target
          AND pol.polname IN (
            'session_visibility_insert_isolation',
            'session_visibility_isolation',
            'session_visibility_update_isolation')
        ORDER BY pol.polname
      LOOP
        IF pg_catalog.strpos(coalesce(policy.qual, '') || coalesce(policy.with_check, ''),
            'deleted_sessions') > 0 THEN
          CONTINUE;
        END IF;
        IF policy.qual IS NOT NULL AND policy.with_check IS NOT NULL THEN
          EXECUTE pg_catalog.format('ALTER POLICY %I ON usage_events USING ((%s) OR %s) WITH CHECK ((%s) OR %s)',
            policy.polname, policy.qual, deleted_clause, policy.with_check, deleted_clause);
        ELSIF policy.qual IS NOT NULL THEN
          EXECUTE pg_catalog.format('ALTER POLICY %I ON usage_events USING ((%s) OR %s)',
            policy.polname, policy.qual, deleted_clause);
        ELSE
          EXECUTE pg_catalog.format('ALTER POLICY %I ON usage_events WITH CHECK ((%s) OR %s)',
            policy.polname, policy.with_check, deleted_clause);
        END IF;
      END LOOP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;

-- Every one of the three policies now carries the clause (a policy renamed or
-- dropped on this install would otherwise leave it out silently).
DO $verify$
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_policy pol
      WHERE pol.polrelid = 'usage_events'::regclass
        AND pol.polname IN (
          'session_visibility_insert_isolation',
          'session_visibility_isolation',
          'session_visibility_update_isolation')
        AND pg_catalog.strpos(
          coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '')
            || coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), ''),
          'deleted_sessions') > 0) <> 3 THEN
    RAISE EXCEPTION 'usage_events session visibility policies were not all extended';
  END IF;
END
$verify$;
