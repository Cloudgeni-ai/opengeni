-- deployment-mode: rolling
-- Nine of the ten owner-only policies of sessions are declared TO the table
-- owner. Each is permissive and reads "CURRENT_USER is the owner AND ...", so for the
-- runtime role it is always false. Declared for PUBLIC it still counted as one
-- of that role's policies: PostgreSQL copied it into every stored plan that
-- reads sessions, including the visibility probe inlined into the plans of the
-- session child tables, in every connection.
--
-- The rows each role may read or write stay the same. The expressions do not
-- change, so only the owner can ever satisfy one, and a permissive policy that
-- is false adds nothing to the others. The policies already declared this way
-- (zz_maintenance_claim_*, vault_authority_*) are the pattern.
--
-- session_ownership_capability_write stays declared for PUBLIC on purpose. While
-- a second permissive policy covers every command, the row filter is an OR, so
-- the account and the workspace that row security asks for can't become index
-- conditions. Without it they do, in every read of sessions, and PostgreSQL
-- then picks indexes on them that read all chats of a workspace where the
-- query's own condition finds a few.
--
-- A policy is changed only when its whole expression, in USING and in WITH
-- CHECK, is the owner condition or that condition AND something; anything else
-- stops the migration. pg_get_expr parenthesizes a mixed AND/OR, so an
-- expression that starts "((owner condition) AND " is an AND at the top.
-- Rerunning finds the policies declared and changes nothing.
DO $migration$
DECLARE
  target constant regclass := 'sessions'::regclass;
  owner_name constant name := (
    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    FROM pg_catalog.pg_class relation
    WHERE relation.oid = target
  );
  owner_conditions constant text[] := ARRAY[
    pg_catalog.format('(CURRENT_USER = %L::name)', owner_name),
    pg_catalog.format('((CURRENT_USER)::text = %L::text)', owner_name),
    pg_catalog.format(
      '(CURRENT_USER = ( SELECT pg_get_userbyid(relation.relowner) AS pg_get_userbyid FROM pg_class relation WHERE (relation.oid = (%L::regclass)::oid)))',
      target::text
    )
  ];
  policy record;
BEGIN
  FOR policy IN
    SELECT pol.polname,
      pol.polpermissive,
      expected.name AS expected_name,
      coalesce(pol.polroles = '{0}'::oid[], false) AS for_public,
      pg_catalog.array_remove(ARRAY[
        pg_catalog.regexp_replace(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '\s+', ' ', 'g'),
        pg_catalog.regexp_replace(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '\s+', ' ', 'g')
      ], NULL) AS expressions
    FROM pg_catalog.unnest(ARRAY[
      'organization_tenancy_inventory_capability_read',
      'organization_tenancy_parity_capability_read',
      'personal_document_authority_capability_read',
      'scoped_compute_capability_insert',
      'scoped_compute_capability_read',
      'scoped_compute_capability_update',
      'session_tenancy_fence_inventory_read',
      'session_tenancy_fenced_owner_read',
      'sessions_automatic_title_quarantine_v1'
    ]) AS expected(name)
    LEFT JOIN pg_catalog.pg_policy pol
      ON pol.polrelid = target AND pol.polname = expected.name
    ORDER BY expected.name
  LOOP
    IF policy.polname IS NULL THEN
      RAISE EXCEPTION 'policy % on % is missing', policy.expected_name, target;
    END IF;
    CONTINUE WHEN NOT policy.for_public;
    IF NOT policy.polpermissive
      OR pg_catalog.cardinality(policy.expressions) = 0
      OR EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(policy.expressions) AS expression(body)
        WHERE NOT EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(owner_conditions) AS owner_condition(body)
          WHERE expression.body = owner_condition.body
            OR pg_catalog.starts_with(expression.body, '(' || owner_condition.body || ' AND ')
        )
      )
    THEN
      RAISE EXCEPTION 'policy % on % is not an owner-only permissive policy', policy.polname, target;
    END IF;
    EXECUTE pg_catalog.format('ALTER POLICY %I ON %s TO %I', policy.polname, target, owner_name);
  END LOOP;
END
$migration$;
