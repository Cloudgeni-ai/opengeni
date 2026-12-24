-- deployment-mode: rolling
-- contract-step: no release reads or writes audience_backfill_pending; 2092 added it only for 2100 and 2101, which are done.
-- 2100's backfill is complete and 2101 checked it: remove the owner-only
-- policy on site_sql_databases (2094) and the pending flag (2092). Both only
-- change the catalog.
DROP POLICY IF EXISTS app_data_audience_backfill_databases ON site_sql_databases;
ALTER TABLE site_sql_databases DROP COLUMN IF EXISTS audience_backfill_pending;
