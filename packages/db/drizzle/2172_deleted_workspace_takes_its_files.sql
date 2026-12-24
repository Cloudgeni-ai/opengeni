-- deployment-mode: rolling
-- Deleting a workspace also deletes the files it stored.
--
-- The rows went with the workspace, but only its app package files, Site Data
-- files and Site SQL databases were recorded for removal (1908). Uploaded and
-- generated files, recordings, app pages, captures, browser state and feedback
-- screenshots stayed in object storage, with nothing left that named them.
--
-- The deletion now records the rest as well, in the same transaction, and the
-- retry pass that already empties the outbox removes them. The list is
-- workspace_stored_objects_v1 (2125), which retention and account deletion use,
-- plus the files that go with the workspace.
--
-- complete_workspace_temporal_connector_cleanups does the recording, because
-- every workspace deletion already calls it, also in the previous release while
-- both run. It runs as the owner, since the person deleting the workspace may
-- not see every chat and file in it. A new function or a trigger on workspaces
-- would need owner rights too, and a running release refuses one that it
-- doesn't know.
--
--   * Left out here: what the request records and removes itself (1908).
--   * A person's private file does not go with a workspace, so it stays.
--   * Objects of editable documents are left out: they may be shared with
--     another workspace, and a workspace that holds one can't be deleted this
--     way (editable_artifacts_workspace_fk). Retention and account deletion
--     erase those with their own check.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.complete_workspace_temporal_connector_cleanups(
  p_account_id uuid, p_workspace_id uuid
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  completed_rows bigint := 0;
  previous_access jsonb;
BEGIN
  IF p_account_id IS DISTINCT FROM
      nullif(pg_catalog.current_setting('opengeni.account_id', true), '')::uuid
    OR p_workspace_id IS DISTINCT FROM
      nullif(pg_catalog.current_setting('opengeni.workspace_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'workspace connector cleanup scope is invalid'
      USING ERRCODE = '42501';
  END IF;
  UPDATE temporal_schedule_cleanup_outbox cleanup
  SET scheduled_task_id = NULL,
      connector_cleanup_subject_id = NULL,
      connector_cleanup_snapshot = NULL,
      connector_cleanup_completed_at = NULL,
      updated_at = pg_catalog.clock_timestamp()
  WHERE cleanup.account_id = p_account_id
    AND cleanup.workspace_id = p_workspace_id
    AND cleanup.connector_cleanup_snapshot IS NOT NULL;
  GET DIAGNOSTICS completed_rows = ROW_COUNT;

  previous_access := opengeni_private.retention_access_open_v1(p_account_id, NULL);
  INSERT INTO workspace_deletion_cleanup_outbox (account_id, workspace_id, kind, target_key, bucket)
  SELECT p_account_id, p_workspace_id, 'object', stored.target_key, stored.bucket
  FROM (
    SELECT object.object_key AS target_key, NULL::text AS bucket
    FROM opengeni_private.workspace_stored_objects_v1(p_account_id, p_workspace_id) object
    WHERE object.object_kind NOT IN
      ('editable_artifact_blob', 'site_sql', 'site_file', 'app_package_export')
    UNION ALL
    SELECT file.object_key, file.bucket FROM files file
    WHERE file.account_id = p_account_id AND file.workspace_id = p_workspace_id
      AND file.private_owner_subject_ids IS NULL
  ) stored
  ON CONFLICT (workspace_id, kind, target_key) DO NOTHING;
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  RETURN completed_rows;
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;
