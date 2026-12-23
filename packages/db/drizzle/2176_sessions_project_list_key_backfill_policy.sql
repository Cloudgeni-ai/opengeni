-- deployment-mode: rolling
-- Lets 2177's batches read and lock sessions as the migration owner; see 2175.
-- Only the catalog changes, and 2178 drops it.

CREATE POLICY session_project_list_key_backfill ON sessions
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'sessions'::regclass)
    AND pg_catalog.current_setting('opengeni.session_project_list_key_backfill', true) = '1'
  )
  WITH CHECK (false);
