-- deployment-mode: rolling
-- Removing a workspace member (workspace_membership_removal_command) deletes
-- the member's own new chat drafts while it holds the session visibility write
-- capability. new_session_drafts admits a row only to the subject it belongs to, so
-- under an owner without BYPASSRLS (the posture docs/deployment.md describes)
-- the routine saw none of the removed member's rows and left them behind.
-- session_list_snapshots, which the same routine clears, already admits its
-- owner under that capability (session_visibility_cache_stripping); this adds
-- the same test to new_session_drafts, for the owner alone. Production's owner bypasses
-- row security and evaluates neither, so its results are unchanged. The
-- runtime role cannot hold the capability and is not named by the policy.
-- One table per migration, so CREATE POLICY holds ACCESS EXCLUSIVE on this
-- table alone. Each attempt waits at most 300 ms for the lock; a busy table is
-- retried after a short random pause. Rerunning changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'new_session_drafts'::regclass;
  owner_role name;
  attempt integer;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(relation.relowner) INTO STRICT owner_role
  FROM pg_catalog.pg_class relation WHERE relation.oid = target;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy existing
        WHERE existing.polrelid = target
          AND existing.polname = 'session_visibility_cache_stripping'
      ) THEN
        EXECUTE pg_catalog.format(
          'CREATE POLICY session_visibility_cache_stripping ON %s TO %I '
          'USING ((NULLIF(pg_catalog.current_setting(''opengeni.session_visibility_write_capability'', true), '''') IS NOT NULL) '
          'AND session_visibility_lifecycle_capability_held()) '
          'WITH CHECK ((NULLIF(pg_catalog.current_setting(''opengeni.session_visibility_write_capability'', true), '''') IS NOT NULL) '
          'AND session_visibility_lifecycle_capability_held())',
          target, owner_role);
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
