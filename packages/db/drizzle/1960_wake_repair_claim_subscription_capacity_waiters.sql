-- deployment-mode: rolling
-- The session-work inventory (the next migration) reads
-- subscription_capacity_waiters under the wake dispatcher's 'wakes'
-- maintenance claim: its cutover settlement leaves a turn parked on a live
-- capacity waiter to that waiter. Under an owner without BYPASSRLS, FORCE RLS
-- hid every waiter from it, so such a turn was selected on every lap.
--
-- This registers the claim's read of the table (maintenance_claim_grants,
-- 1800) and gives the table the owner-only zz_maintenance_claim_select policy
-- testing that capability, as 1801-1848 did for every table a claim reads.
-- The policy is an InitPlan, evaluated once per statement, never per row; it
-- admits only a transaction holding a claim granted the capability, which
-- only the dispatcher's SECURITY DEFINER routines open, and an owner that
-- bypasses row security (production's) never evaluates it.
--
-- Rolling: no policy of the previous release tests the new capability, and
-- the runtime role is not named by the new policy, so every existing read
-- answers as before. One table, so CREATE POLICY holds ACCESS EXCLUSIVE on it
-- alone; each attempt waits at most 300 ms for the lock and a busy table is
-- retried after a short random pause (under 20 s in all). A
-- zz_maintenance_claim_select policy already here must be exactly the one
-- this creates. Rerunning changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'subscription_capacity_waiters'::regclass;
  predicate constant regprocedure :=
    'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  relation_name text;
  owner_role name;
  owner_oid oid;
  existing record;
  attempt integer;
BEGIN
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname) INTO STRICT relation_name
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  SELECT routine.proowner, pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_oid, owner_role
  FROM pg_catalog.pg_proc routine WHERE routine.oid = predicate;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
      VALUES ('wakes', 'select:' || relation_name)
      ON CONFLICT DO NOTHING;
      SELECT policy.polcmd, policy.polpermissive, policy.polroles,
        policy.polqual IS NOT NULL AND policy.polwithcheck IS NOT NULL AS both_clauses,
        (pg_catalog.regexp_match(
          pg_catalog.pg_get_expr(COALESCE(policy.polqual, policy.polwithcheck), policy.polrelid),
          '^\( SELECT (?:opengeni_private\.)?maintenance_claim_active\(\(CURRENT_USER\)::text, ''([^'']+)''::text\) AS maintenance_claim_active\)$'
        ))[1] AS capability
      INTO existing
      FROM pg_catalog.pg_policy policy
      WHERE policy.polrelid = target AND policy.polname = 'zz_maintenance_claim_select';
      IF NOT FOUND THEN
        EXECUTE pg_catalog.format(
          'CREATE POLICY zz_maintenance_claim_select ON %s FOR SELECT TO %I USING ((SELECT '
          'opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
          target, owner_role, 'select:' || relation_name);
      ELSIF NOT existing.polpermissive OR existing.both_clauses
        OR existing.polroles IS DISTINCT FROM ARRAY[owner_oid]
        OR existing.polcmd IS DISTINCT FROM 'r'::"char"
        OR existing.capability IS DISTINCT FROM 'select:' || relation_name THEN
        RAISE EXCEPTION 'policy zz_maintenance_claim_select on % is not the maintenance claim policy this migration expects',
          target;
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
