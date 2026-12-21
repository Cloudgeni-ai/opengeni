-- deployment-mode: rolling
-- The owner-only window of 2093, on workspace_artifact_versions: 2100 and
-- 2101 read the server manifest of each app's current version. Dropped by
-- 2108.
CREATE POLICY app_data_audience_backfill_artifact_versions ON workspace_artifact_versions
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'workspace_artifact_versions'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'workspace_artifact_versions'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
