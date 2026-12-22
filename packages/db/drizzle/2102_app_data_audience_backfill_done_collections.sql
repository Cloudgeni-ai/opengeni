-- deployment-mode: rolling
-- contract-step: no release reads or writes audience_backfill_pending; 2092 added it only for 2100 and 2101, which are done.
-- 2100's backfill is complete and 2101 checked it: remove the owner-only
-- policy on site_data_collections (2093) and the pending flag (2092). One
-- table per file; both only change the catalog.
DROP POLICY IF EXISTS app_data_audience_backfill_collections ON site_data_collections;
ALTER TABLE site_data_collections DROP COLUMN IF EXISTS audience_backfill_pending;
