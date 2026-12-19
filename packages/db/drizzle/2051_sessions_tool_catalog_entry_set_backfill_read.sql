-- deployment-mode: rolling
-- 2053 fills session_attempt_tool_catalogs.entry_set_digest (2050) as the
-- migration owner. The catalogs' restrictive session_visibility_isolation
-- policy admits a row only when its session row is visible, which FORCE RLS
-- hides from the owner. This owner-only read arm opens sessions to exactly
-- the table owner with the transaction-local setting migrate.ts gives 2053;
-- the application role never passes it. It only adds a policy; dropped by
-- 2054.
SET LOCAL lock_timeout = '5s';

CREATE POLICY sessions_tool_catalog_entry_set_backfill_read ON sessions
  AS PERMISSIVE FOR SELECT
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.tool_catalog_entry_set_backfill', true) = '1'
  );
