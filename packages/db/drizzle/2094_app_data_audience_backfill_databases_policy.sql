-- deployment-mode: rolling
-- The owner-only window of 2093, on site_sql_databases: 2100 and 2101 read
-- and set the apps' SQL database audiences. Dropped by 2103.
CREATE POLICY app_data_audience_backfill_databases ON site_sql_databases
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_sql_databases'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_sql_databases'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
