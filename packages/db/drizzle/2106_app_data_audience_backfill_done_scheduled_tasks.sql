-- deployment-mode: rolling
-- 2100's backfill is complete and 2101 checked it: remove the owner-only
-- policy on scheduled_tasks (2097). It only changes the catalog.
DROP POLICY IF EXISTS app_data_audience_backfill_scheduled_tasks ON scheduled_tasks;
