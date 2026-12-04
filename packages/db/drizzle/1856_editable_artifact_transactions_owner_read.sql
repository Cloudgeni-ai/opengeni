-- deployment-mode: rolling
-- validate_editable_artifact_projection, the SECURITY DEFINER constraint
-- trigger that checks every editable artifact write against its durable
-- facts, is deferred to commit, after a maintenance routine has removed its
-- claim or when no tenant scope is set (the materialization claimer, replica
-- lease and outbox writers). It reads editable_artifact_transactions for the written row's own
-- artifact. The other tables it reads already admit their owner outright
-- (editable_artifact_materializer_owner); this one did not, so under an owner
-- without BYPASSRLS (the posture docs/deployment.md describes) the trigger
-- found no row and refused the write. This adds the same owner-only read,
-- which is what production's owner (BYPASSRLS) already sees, so its results
-- are unchanged. The policy names the owner alone, so the runtime role does
-- not evaluate it.
-- One table per migration, so CREATE POLICY holds ACCESS EXCLUSIVE on this
-- table alone. Each attempt waits at most 300 ms for the lock; a busy table is
-- retried after a short random pause (under 20 s in all). Rerunning changes
-- nothing.
DO $migration$
DECLARE
  target constant regclass := 'editable_artifact_transactions'::regclass;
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
          AND existing.polname = 'editable_artifact_materializer_owner'
      ) THEN
        EXECUTE pg_catalog.format(
          'CREATE POLICY editable_artifact_materializer_owner ON %s FOR SELECT TO %I USING (true)',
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
