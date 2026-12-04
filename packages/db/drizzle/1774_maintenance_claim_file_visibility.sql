-- deployment-mode: rolling
-- The restrictive files_personal_owner (select) and files_personal_owner_update
-- policies hide a personal file from everyone but its owner's requests. The
-- expired upload cleanup and the retained screenshot maintenance (1775) read
-- and fail files across every tenant under a maintenance claim, and an owner
-- that bypasses row security (production's) sees personal files too, so each
-- policy now also passes a transaction whose claim the registry (1724) grants
-- 'visibility:<schema>.files'. The test is an InitPlan, evaluated at most once
-- per statement and only for a row the policy's earlier tests refuse; for any
-- role but the routines' owner it is false at once. The rest of each policy is
-- unchanged.
-- One table per migration, so ALTER POLICY holds ACCESS EXCLUSIVE on this
-- table alone. Each attempt waits at most 300 ms for the lock, so queries
-- queued behind it stall no longer than that; a busy table is retried after a
-- short random pause (under 20 s in all). Rerunning finds the test and changes
-- nothing.
DO $migration$
DECLARE
  target constant regclass := 'files'::regclass;
  relation_name text;
  claim_test text;
  policy record;
  next_qual text;
  next_check text;
  attempt integer;
BEGIN
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname) INTO STRICT relation_name
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  claim_test := pg_catalog.format(
    '( SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text))',
    'visibility:' || relation_name);
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      FOR policy IN
        SELECT existing.polname,
          pg_catalog.pg_get_expr(existing.polqual, existing.polrelid) AS qual,
          pg_catalog.pg_get_expr(existing.polwithcheck, existing.polrelid) AS with_check
        FROM pg_catalog.pg_policy existing
        WHERE existing.polrelid = target
          AND existing.polname IN ('files_personal_owner', 'files_personal_owner_update')
          AND NOT existing.polpermissive
        ORDER BY existing.polname
      LOOP
        CONTINUE WHEN pg_catalog.strpos(
          pg_catalog.concat_ws(' ', policy.qual, policy.with_check),
          pg_catalog.quote_literal('visibility:' || relation_name)) > 0;
        next_qual := CASE WHEN policy.qual IS NOT NULL
          THEN pg_catalog.format('(%s) OR %s', policy.qual, claim_test) END;
        next_check := CASE WHEN policy.with_check IS NOT NULL
          THEN pg_catalog.format('(%s) OR %s', policy.with_check, claim_test) END;
        EXECUTE pg_catalog.format('ALTER POLICY %I ON %s %s', policy.polname, target, pg_catalog.concat_ws(' ',
          CASE WHEN next_qual IS NOT NULL THEN pg_catalog.format('USING (%s)', next_qual) END,
          CASE WHEN next_check IS NOT NULL THEN pg_catalog.format('WITH CHECK (%s)', next_check) END));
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
