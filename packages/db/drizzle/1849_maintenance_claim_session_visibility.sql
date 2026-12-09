-- deployment-mode: rolling
-- The restrictive session_visibility_isolation and site_viewer_isolation
-- policies on sessions let a maintenance claim through by naming each
-- operation that may: seven maintenance_claim_active calls, one per
-- operation, that the runtime role also evaluates on every statement. They
-- now test one capability, 'visibility:<schema>.sessions', that the registry
-- (1800) grants those seven operations and the ones 1852 adds, so a new
-- operation needs a registry row rather than another edit of these policies.
-- The rest of each policy is unchanged, and both admit the same rows: every
-- operation the old test named holds the capability (the migration stops
-- otherwise), and no other operation did before 1852.
-- One table per migration, so ALTER POLICY holds ACCESS EXCLUSIVE on this
-- table alone. Each attempt waits at most 300 ms for the lock, so queries
-- queued behind it stall no longer than that; a busy table is retried after a
-- short random pause (under 20 s in all). Rerunning finds the new test and
-- changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'sessions'::regclass;
  call_pattern constant text :=
    '(?:opengeni_private\.)?maintenance_claim_active\(\(CURRENT_USER\)::text, ''([a-z_]+)''::text\)';
  block_pattern constant text :=
    '\( SELECT \(' || call_pattern || '(?: OR ' || call_pattern || ')*\)\)';
  relation_name text;
  visibility_capability text;
  replacement text;
  policy record;
  next_qual text;
  next_check text;
  attempt integer;
BEGIN
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname) INTO STRICT relation_name
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  visibility_capability := 'visibility:' || relation_name;
  replacement := pg_catalog.format(
    '( SELECT opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text))',
    visibility_capability);
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      FOR policy IN
        SELECT existing.polname,
          pg_catalog.pg_get_expr(existing.polqual, existing.polrelid) AS qual,
          pg_catalog.pg_get_expr(existing.polwithcheck, existing.polrelid) AS with_check
        FROM pg_catalog.pg_policy existing
        WHERE existing.polrelid = target
          AND existing.polname IN ('session_visibility_isolation', 'site_viewer_isolation')
          AND NOT existing.polpermissive
        ORDER BY existing.polname
      LOOP
        -- Every operation the old test names must hold the capability.
        IF EXISTS (
          SELECT 1
          FROM pg_catalog.regexp_matches(
            pg_catalog.concat_ws(' ', policy.qual, policy.with_check), call_pattern, 'g'
          ) AS named(parts)
          WHERE NOT EXISTS (
            SELECT 1 FROM opengeni_private.maintenance_claim_grants granted
            WHERE granted.operation = named.parts[1] AND granted.capability = visibility_capability
          )
        ) THEN
          RAISE EXCEPTION 'policy % on % names an operation without %',
            policy.polname, target, visibility_capability;
        END IF;
        next_qual := pg_catalog.regexp_replace(policy.qual, block_pattern, replacement, 'g');
        next_check := pg_catalog.regexp_replace(policy.with_check, block_pattern, replacement, 'g');
        IF pg_catalog.concat_ws(' ', next_qual, next_check) ~ call_pattern THEN
          RAISE EXCEPTION 'policy % on % has an unexpected maintenance claim test', policy.polname, target;
        END IF;
        IF next_qual IS DISTINCT FROM policy.qual OR next_check IS DISTINCT FROM policy.with_check THEN
          EXECUTE pg_catalog.format('ALTER POLICY %I ON %s %s', policy.polname, target, pg_catalog.concat_ws(' ',
            CASE WHEN next_qual IS NOT NULL THEN pg_catalog.format('USING (%s)', next_qual) END,
            CASE WHEN next_check IS NOT NULL THEN pg_catalog.format('WITH CHECK (%s)', next_check) END));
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
