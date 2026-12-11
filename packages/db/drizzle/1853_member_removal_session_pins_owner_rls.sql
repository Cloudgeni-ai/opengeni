-- deployment-mode: rolling
-- Removing a workspace member (workspace_membership_removal_command) deletes
-- the member's own chat pins while it holds the session visibility write
-- capability. session_pins admits a row only to the subject it belongs to, so
-- under an owner without BYPASSRLS (the posture docs/deployment.md describes)
-- the routine saw none of the removed member's rows and left them behind.
-- session_list_snapshots, which the same routine clears, already admits its
-- owner under that capability (session_visibility_cache_stripping); this adds
-- the same test to session_pins (SELECT and DELETE, all the routine does), for
-- the owner alone. Production's owner bypasses row security and evaluates
-- none of it, so its results are unchanged. The runtime role cannot hold the
-- capability and is not named by the policies.
-- One table per migration, so CREATE POLICY holds ACCESS EXCLUSIVE on this
-- table alone. Each attempt waits at most 300 ms for the lock; a busy table is
-- retried after a short random pause. Rerunning changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'session_pins'::regclass;
  owner_role name;
  command text;
  attempt integer;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(relation.relowner) INTO STRICT owner_role
  FROM pg_catalog.pg_class relation WHERE relation.oid = target;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      -- The routine reads and deletes these rows; it never inserts or
      -- updates them, so the policies cover SELECT and DELETE only.
      FOREACH command IN ARRAY ARRAY['select', 'delete'] LOOP
        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy existing
          WHERE existing.polrelid = target
            AND existing.polname = 'session_visibility_cache_stripping_' || command
        ) THEN
          EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR %s TO %I '
            'USING ((NULLIF(pg_catalog.current_setting(''opengeni.session_visibility_write_capability'', true), '''') IS NOT NULL) '
            'AND session_visibility_lifecycle_capability_held())',
            'session_visibility_cache_stripping_' || command, target, pg_catalog.upper(command), owner_role);
        END IF;
      END LOOP;
      -- session_visibility_lifecycle_capability_held, which these policies
      -- and session_visibility_cache_stripping on session_list_snapshots
      -- call, names session_visibility_write_capabilities unqualified; with
      -- pg_temp listed last a session's temporary table can no longer stand
      -- in for it. Its results are otherwise unchanged.
      EXECUTE pg_catalog.format(
        'ALTER FUNCTION %I.session_visibility_lifecycle_capability_held() SET search_path TO %I, pg_catalog, pg_temp',
        pg_catalog.current_schema(), pg_catalog.current_schema());
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
