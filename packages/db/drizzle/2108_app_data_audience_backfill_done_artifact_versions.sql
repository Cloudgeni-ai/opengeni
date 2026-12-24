-- deployment-mode: rolling
-- 2100's backfill is complete and 2101 checked it: remove the owner-only
-- policy on workspace_artifact_versions (2099). It only changes the catalog.
DROP POLICY IF EXISTS app_data_audience_backfill_artifact_versions ON workspace_artifact_versions;
