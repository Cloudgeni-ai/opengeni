-- deployment-mode: rolling
-- credit_ledger_entries' permissive row policies are OR'd per row. Where the
-- tables' owner does not bypass row security (the posture docs/deployment.md
-- describes, dedicated-schema installs and the restricted test posture), an
-- owner-run reader such as the Usage page's SECURITY DEFINER readers or
-- billing maintenance ran two SECURITY DEFINER checks for every ledger row it
-- read. Production's owner bypasses row security and evaluates none of these
-- policies, so there nothing changes.
--
-- * subscription_plan_maintenance_inventory_read reads no row column. It is
--   now a scalar subquery, evaluated once per statement with the same result.
-- * video_allowance_owner_read looked up the transaction's usage allowance
--   capability for every row, though the tenant policy
--   (credit_ledger_account_workspace_isolation) already showed it. It now
--   first asks that same tenant expression and looks the capability up only
--   for a row the tenant policy does not show. The OR of the policies is
--   unchanged: a row the tenant policy shows stays visible, and any other row
--   is visible exactly when the capability check says so, as before.
--
-- Both policies keep their name, command, roles and permissive mode; only
-- their USING expression changes. A policy that no longer has the shape this
-- expects stops the migration before anything changes.
-- One table per migration, so ALTER POLICY holds ACCESS EXCLUSIVE on this
-- table alone. Each attempt waits at most 300 ms for the lock, so queries
-- queued behind it stall no longer than that; a busy table is retried after a
-- short random pause (under 20 s in all), as 1624 and 1807 do.
SET LOCAL statement_timeout = '5min';

DO $migration$
DECLARE
  ledger constant regclass := 'credit_ledger_entries'::regclass;
  prior_path text := pg_catalog.current_setting('search_path');
  inventory_qual text;
  inventory_tree text;
  tenant_qual text;
  video_qual text;
  video_parts text[];
  attempt integer;
BEGIN
  -- Deparse with fully qualified names, so the rewritten policies resolve the
  -- same routines whatever the reader's search_path.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  SELECT pg_catalog.pg_get_expr(p.polqual, p.polrelid), p.polqual::text INTO inventory_qual, inventory_tree
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ledger AND p.polname = 'subscription_plan_maintenance_inventory_read'
    AND p.polcmd = 'r' AND p.polpermissive AND p.polroles = '{0}' AND p.polwithcheck IS NULL;
  SELECT pg_catalog.pg_get_expr(p.polqual, p.polrelid) INTO tenant_qual
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ledger AND p.polname = 'credit_ledger_account_workspace_isolation'
    AND p.polcmd = '*' AND p.polpermissive AND p.polroles = '{0}';
  SELECT pg_catalog.pg_get_expr(p.polqual, p.polrelid) INTO video_qual
  FROM pg_catalog.pg_policy p WHERE p.polrelid = ledger AND p.polname = 'video_allowance_owner_read'
    AND p.polcmd = 'r' AND p.polpermissive AND p.polroles = '{0}' AND p.polwithcheck IS NULL;
  PERFORM pg_catalog.set_config('search_path', prior_path, true);

  -- Row-independent: no column reference and no subquery of its own.
  IF inventory_qual IS NULL OR inventory_tree ~ '\{(VAR|SUBLINK) '
    OR inventory_qual !~ 'session_tenancy_fence_owner_policy_active\(' THEN
    RAISE EXCEPTION 'subscription_plan_maintenance_inventory_read on % is not the policy this migration expects: %',
      ledger, inventory_qual;
  END IF;
  -- The guard is the tenant policy's own expression, so it can only skip the
  -- capability lookup for a row that policy already shows.
  video_parts := pg_catalog.regexp_match(video_qual,
    '^\(\((CURRENT_USER = ''[^'']+''::name)\) AND ((\S+\.)?usage_allowance_capability_active\(account_id, workspace_id\))\)$');
  IF tenant_qual IS NULL OR tenant_qual !~ '^(\S+\.)?optional_workspace_rls_visible\(account_id, workspace_id\)$'
    OR video_parts IS NULL THEN
    RAISE EXCEPTION 'tenant or video allowance policy on % is not the one this migration expects: % / %',
      ledger, tenant_qual, video_qual;
  END IF;

  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
      EXECUTE pg_catalog.format('ALTER POLICY subscription_plan_maintenance_inventory_read ON %s USING ((SELECT %s))',
        ledger, inventory_qual);
      EXECUTE pg_catalog.format('ALTER POLICY video_allowance_owner_read ON %s USING (%s AND (%s) IS NOT TRUE AND %s)',
        ledger, video_parts[1], tenant_qual, video_parts[2]);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
