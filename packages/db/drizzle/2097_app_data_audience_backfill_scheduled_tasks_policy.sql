-- deployment-mode: rolling
-- The owner-only window of 2093, on scheduled_tasks: 2100 and 2101 read the
-- shared app syncs. App syncs never name a reusable session
-- (scheduled_tasks_action_chk), so the restrictive session visibility
-- policy passes them. Dropped by 2106.
CREATE POLICY app_data_audience_backfill_scheduled_tasks ON scheduled_tasks
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'scheduled_tasks'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation
      WHERE relation.oid = 'scheduled_tasks'::regclass)
    AND pg_catalog.current_setting('opengeni.app_data_audience_backfill', true) = '1'
  );
