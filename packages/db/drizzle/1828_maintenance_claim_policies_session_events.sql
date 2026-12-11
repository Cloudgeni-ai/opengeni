-- deployment-mode: rolling
-- session_events gets one owner-only policy per command that a registered
-- maintenance capability grants on it (1800), named zz_maintenance_claim_<command>
-- and testing maintenance_claim_active for '<command>:<schema>.session_events', and
-- loses each per-operation policy (maintenance_<operation>_<command> and the
-- like) whose operation the registry grants that capability. Both happen in
-- one transaction, so the routines' owner is admitted to exactly the rows it
-- was before, and only while its routine holds the claim. The new policies
-- apply to the owner alone (the only role maintenance_claim_active can admit),
-- so the runtime role stops evaluating the per-operation ones. An owner that
-- bypasses row security (production's) evaluates none of them.
-- PostgreSQL ORs a table's permissive policies in reverse name order; the zz_
-- prefix sorts these last so they are tested first, once per statement
-- (an InitPlan), ahead of any row-by-row test.
-- One table per migration, so CREATE and DROP POLICY hold ACCESS EXCLUSIVE on
-- this table alone. Each attempt waits at most 300 ms for the lock, so
-- queries queued behind it stall no longer than that; a busy table is retried
-- after a short random pause (under 20 s in all). A zz_maintenance_claim_
-- policy already on the table must be exactly the one this creates, or the
-- migration stops before dropping anything. Rerunning changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'session_events'::regclass;
  predicate constant regprocedure :=
    'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  relation_name text;
  owner_role name;
  owner_oid oid;
  command text;
  policy record;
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
      FOR command IN
        SELECT DISTINCT pg_catalog.split_part(granted.capability, ':', 1)
        FROM opengeni_private.maintenance_claim_grants granted
        WHERE pg_catalog.split_part(granted.capability, ':', 2) = relation_name
          AND pg_catalog.split_part(granted.capability, ':', 1) <> 'visibility'
        ORDER BY 1
      LOOP
        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy existing
          WHERE existing.polrelid = target
            AND existing.polname = 'zz_maintenance_claim_' || command
        ) THEN
          EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR %s TO %I %s ((SELECT '
            'opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
            'zz_maintenance_claim_' || command, target, pg_catalog.upper(command), owner_role,
            CASE command WHEN 'insert' THEN 'WITH CHECK' ELSE 'USING' END,
            command || ':' || relation_name);
        END IF;
      END LOOP;
      -- A zz_maintenance_claim_ policy already here must be exactly the one
      -- this would create, before any per-operation policy goes.
      FOR policy IN
        SELECT existing.polname, existing.polcmd, existing.polpermissive, existing.polroles,
          existing.polqual IS NOT NULL AND existing.polwithcheck IS NOT NULL AS both_clauses,
          (pg_catalog.regexp_match(
            pg_catalog.pg_get_expr(COALESCE(existing.polqual, existing.polwithcheck), existing.polrelid),
            '^\( SELECT (?:opengeni_private\.)?maintenance_claim_active\(\(CURRENT_USER\)::text, ''([^'']+)''::text\) AS maintenance_claim_active\)$'
          ))[1] AS capability
        FROM pg_catalog.pg_policy existing
        WHERE existing.polrelid = target
          AND existing.polname LIKE 'zz\_maintenance\_claim\_%'
      LOOP
        command := pg_catalog.substr(policy.polname, 22);
        IF NOT policy.polpermissive OR policy.both_clauses
          OR policy.polroles IS DISTINCT FROM ARRAY[owner_oid]
          OR policy.polcmd IS DISTINCT FROM (CASE command WHEN 'select' THEN 'r' WHEN 'insert' THEN 'a'
            WHEN 'update' THEN 'w' WHEN 'delete' THEN 'd' END)::"char"
          OR policy.capability IS DISTINCT FROM command || ':' || relation_name THEN
          RAISE EXCEPTION 'policy % on % is not the maintenance claim policy this migration expects',
            policy.polname, target;
        END IF;
      END LOOP;
      FOR policy IN
        SELECT existing.polname, matched.parts[1] AS operation,
          CASE existing.polcmd WHEN 'r' THEN 'select' WHEN 'a' THEN 'insert'
            WHEN 'w' THEN 'update' WHEN 'd' THEN 'delete' END AS command
        FROM pg_catalog.pg_policy existing
        CROSS JOIN LATERAL pg_catalog.regexp_match(
          pg_catalog.pg_get_expr(COALESCE(existing.polqual, existing.polwithcheck), existing.polrelid),
          '^\( SELECT (?:opengeni_private\.)?maintenance_claim_active\(\(CURRENT_USER\)::text, ''([a-z_]+)''::text\) AS maintenance_claim_active\)$'
        ) AS matched(parts)
        WHERE matched.parts IS NOT NULL
          AND existing.polrelid = target
          AND existing.polpermissive
          AND existing.polcmd IN ('r', 'a', 'w', 'd')
          AND (existing.polqual IS NULL OR existing.polwithcheck IS NULL)
        ORDER BY existing.polname
      LOOP
        IF NOT EXISTS (
          SELECT 1 FROM opengeni_private.maintenance_claim_grants granted
          WHERE granted.operation = policy.operation
            AND granted.capability = policy.command || ':' || relation_name
        ) OR NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy replacement
          WHERE replacement.polrelid = target
            AND replacement.polname = 'zz_maintenance_claim_' || policy.command
        ) THEN
          RAISE EXCEPTION 'policy % on % is not covered by the maintenance claim registry',
            policy.polname, target;
        END IF;
        EXECUTE pg_catalog.format('DROP POLICY %I ON %s', policy.polname, target);
      END LOOP;
      -- maintenance_titles_select stays: it admits a title claim only to the
      -- events of the chat being titled (a CASE, not a plain claim test). It
      -- now names the owner alone, as the claim policies do: only the owner
      -- can hold a claim, so no row changes, and the runtime role stops
      -- carrying its InitPlan on every session_events read.
      IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy existing
        WHERE existing.polrelid = target AND existing.polname = 'maintenance_titles_select'
          AND existing.polroles IS DISTINCT FROM ARRAY[owner_oid]
      ) THEN
        EXECUTE pg_catalog.format('ALTER POLICY maintenance_titles_select ON %s TO %I', target, owner_role);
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
