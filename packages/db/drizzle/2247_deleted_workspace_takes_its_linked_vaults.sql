-- deployment-mode: rolling
-- A person's own connection to a password manager belongs to the workspace it
-- was added in and goes with it. Their Only me vaults linked through it live in
-- their personal workspace, and the record of which connections a turn could use
-- lives in the turn's workspace. Both kept the connection's row, so deleting
-- the workspace was refused (vaults_provider_connection_id_fkey,
-- turn_connection_authority_connection_fk).
--
-- The deletion now removes both first, in the same transaction. For a vault that
-- is Opengeni's link and its copy of the item list; nothing changes in the
-- password manager. A vault stored in Opengeni names no connection and stays.
-- Nothing is counted or reported, because the vault is private to its owner.
--
-- complete_workspace_temporal_connector_cleanups does it, for the reasons given
-- in 2172: every workspace deletion already calls it, also in the previous
-- release. The body is 2172's plus the block before the access is closed.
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
  owner text;
  other_workspace uuid;
  previous_lock_timeout text;
  going_connections uuid[];
  going_vaults uuid[];
  going_authorities uuid[];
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

  -- What other workspaces of the account hold on the connections that go with
  -- this one. The connections are locked first, so nothing new can name them.
  -- A sync, a turn or the use of a secret may hold a row while it needs the
  -- workspace row that this deletion holds. So the connections, vaults and items
  -- are locked without waiting, and any other row removed here is waited for only
  -- briefly: less than deadlock_timeout. Either way the deletion ends as busy.
  FOR owner IN
    SELECT DISTINCT connection.subject_id FROM connections connection
    WHERE connection.account_id = p_account_id AND connection.workspace_id = p_workspace_id
    ORDER BY connection.subject_id
  LOOP
    PERFORM pg_catalog.set_config('opengeni.subject_id', coalesce(owner, ''), true);
    PERFORM 1 FROM connections connection
    WHERE connection.account_id = p_account_id AND connection.workspace_id = p_workspace_id
      AND connection.subject_id IS NOT DISTINCT FROM owner
    ORDER BY connection.id FOR UPDATE NOWAIT;
  END LOOP;
  PERFORM pg_catalog.set_config('opengeni.subject_id', '', true);
  SELECT pg_catalog.array_agg(connection.id) INTO going_connections FROM connections connection
  WHERE connection.account_id = p_account_id AND connection.workspace_id = p_workspace_id;
  IF going_connections IS NOT NULL THEN
    SELECT pg_catalog.array_agg(going.id), pg_catalog.array_agg(going.authority_id)
    INTO going_vaults, going_authorities
    FROM (
      SELECT vault.id, vault.authority_id FROM vaults vault
      WHERE vault.account_id = p_account_id AND vault.workspace_id <> p_workspace_id
        AND vault.provider_connection_id = ANY (going_connections)
      ORDER BY vault.id FOR UPDATE NOWAIT
    ) going;
    PERFORM 1 FROM vault_items item WHERE item.vault_id = ANY (going_vaults)
    ORDER BY item.id FOR UPDATE NOWAIT;
    previous_lock_timeout := pg_catalog.current_setting('lock_timeout');
    PERFORM pg_catalog.set_config('lock_timeout', '100ms', true);
    DELETE FROM vaults vault WHERE vault.id = ANY (going_vaults);
    UPDATE organization_user_resource_authorities authority SET
      status = 'revoked', revoked_at = pg_catalog.clock_timestamp(),
      generation = authority.generation + 1, updated_at = pg_catalog.clock_timestamp()
    WHERE authority.account_id = p_account_id AND authority.id = ANY (going_authorities)
      AND authority.status <> 'revoked';
    FOR other_workspace IN
      SELECT workspace.id FROM workspaces workspace
      WHERE workspace.account_id = p_account_id AND workspace.id <> p_workspace_id
      ORDER BY workspace.id
    LOOP
      PERFORM pg_catalog.set_config('opengeni.workspace_id', other_workspace::text, true);
      DELETE FROM turn_connection_authority_snapshots snapshot
      WHERE snapshot.account_id = p_account_id AND snapshot.workspace_id = other_workspace
        AND snapshot.connection_id = ANY (going_connections);
    END LOOP;
    PERFORM pg_catalog.set_config('lock_timeout', previous_lock_timeout, true);
  END IF;
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  RETURN completed_rows;
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;
