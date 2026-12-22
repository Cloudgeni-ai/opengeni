-- deployment-mode: rolling
-- 2100's backfill is complete and 2101 checked it: remove the owner-only
-- policy on site_tool_data_resets (2096). It only changes the catalog.
DROP POLICY IF EXISTS app_data_audience_backfill_tool_data_resets ON site_tool_data_resets;
