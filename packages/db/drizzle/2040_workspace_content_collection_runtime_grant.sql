-- deployment-mode: rolling
-- Grants the runtime role EXECUTE on the workspace content collector and its
-- inventory, which 1991 created withheld: the previous release now knows both
-- definers (its runtime posture accepts them granted or withheld) and
-- resolves references to shared values. From this release on the runtime
-- stores tool catalog entries once per workspace (docs/session-storage-
-- lifecycle.md, "Workspace content blobs"), and the session storage pass
-- deletes shared values no session names any more.
--
-- Every configured application role gets it, as provisioning does.
DO $workspace_content_collection_runtime_grant$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.workspace_content_garbage_candidates_v1(integer) TO %I',
      application_role
    );
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.collect_workspace_content_garbage_v1(uuid, integer) TO %I',
      application_role
    );
  END LOOP;
END $workspace_content_collection_runtime_grant$;
