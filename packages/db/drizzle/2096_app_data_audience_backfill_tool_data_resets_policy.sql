-- deployment-mode: rolling
-- The owner-only window of 2093, on site_tool_data_resets: 2100 and 2101 read
-- the resets that lift a deleted shared sync's restriction. Dropped by 2105.
CREATE POLICY app_data_audience_backfill_tool_data_resets ON site_tool_data_resets
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_tool_data_resets'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_tool_data_resets'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
