-- deployment-mode: rolling
-- 2100's batches and 2101's check read and set collection audiences as the
-- migration owner, which FORCE RLS otherwise binds to the GUC-scoped
-- workspace policy, so they would see no rows. This policy passes only the
-- exact table owner with the transaction-local capability
-- opengeni.app_data_audience_backfill, which migrate.ts sets for 2100's
-- batches and 2101 sets itself; the application role never passes it.
-- 2093-2099 open the seven tables the backfill reads or writes, one table per
-- file, and 2102-2108 drop them. The policy only changes the catalog.
CREATE POLICY app_data_audience_backfill_collections ON site_data_collections
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_data_collections'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_data_collections'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
