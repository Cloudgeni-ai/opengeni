-- deployment-mode: rolling
-- The owner-only window of 2093, on workspace_artifacts: 2100 and 2101 read
-- each app's current version for its server code syncs. Dropped by 2107.
CREATE POLICY app_data_audience_backfill_artifacts ON workspace_artifacts
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'workspace_artifacts'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'workspace_artifacts'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
