-- deployment-mode: rolling
-- The owner-only window of 2093, on site_tool_data_sources: 2100 and 2101
-- read the previous release's marks, and the members marker trigger (2092)
-- adds the marker of each target they make 'members'. Dropped by 2104.
CREATE POLICY app_data_audience_backfill_tool_data_sources ON site_tool_data_sources
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_tool_data_sources'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'site_tool_data_sources'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
