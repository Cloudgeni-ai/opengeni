-- deployment-mode: rolling
-- A fork is about to write its copied history before it takes the workspace
-- lock, and so before the new chat's own row exists (2281). Two things on
-- session_history_items stand in the way:
--
--   * Its account, workspace and session keys are checked at the end of each
--     statement. They become DEFERRABLE INITIALLY IMMEDIATE: every transaction
--     that doesn't ask for SET CONSTRAINTS checks them exactly as before, so
--     the previous release sees no difference, also after a rollback to it.
--   * Its restrictive session_visibility_isolation policy wants the chat's row
--     to exist. Its WITH CHECK also lets the routines' owner through while the
--     transaction holds a maintenance claim (1800) for the new operation
--     session_fork_copy. Only an owner that row security binds needs it. What
--     anybody can read or update is unchanged, and the test comes second, so a
--     normal insert never evaluates it.
--
-- Both change the catalog only: no row is read, checked or rewritten, so the
-- time doesn't depend on the size of the table. They do take ACCESS EXCLUSIVE
-- on it. Each attempt waits at most 300 ms for that lock, so queries queued
-- behind it stall no longer than that; a busy table is retried after a short
-- random pause. Rerunning changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'session_history_items'::regclass;
  relation_name text;
  visibility_capability text;
  key_name text;
  current_check text;
  attempt integer;
BEGIN
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname) INTO STRICT relation_name
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  visibility_capability := 'visibility:' || relation_name;
  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  VALUES ('session_fork_copy', visibility_capability)
  ON CONFLICT DO NOTHING;
  FOR attempt IN 1..60 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      FOR key_name IN
        SELECT existing.conname
        FROM pg_catalog.pg_constraint existing
        WHERE existing.conrelid = target AND existing.contype = 'f'
          AND NOT existing.condeferrable
          AND existing.conname IN (
            'session_history_items_account_id_fkey',
            'session_history_items_workspace_id_fkey',
            'session_history_items_session_id_fkey'
          )
        ORDER BY existing.conname
      LOOP
        EXECUTE pg_catalog.format(
          'ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY IMMEDIATE', target, key_name);
      END LOOP;
      SELECT pg_catalog.pg_get_expr(existing.polwithcheck, existing.polrelid)
        INTO STRICT current_check
      FROM pg_catalog.pg_policy existing
      WHERE existing.polrelid = target
        AND existing.polname = 'session_visibility_isolation'
        AND NOT existing.polpermissive;
      IF pg_catalog.strpos(current_check, 'maintenance_claim_active') = 0 THEN
        EXECUTE pg_catalog.format(
          'ALTER POLICY session_visibility_isolation ON %s WITH CHECK (%s OR ('
            || 'SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
          target, current_check, visibility_capability);
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 60 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 1));
    END;
  END LOOP;
END
$migration$;
