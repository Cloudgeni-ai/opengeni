-- deployment-mode: rolling
-- Grants the runtime EXECUTE on the workspace content collector and its
-- inventory, which 1991 withheld because the binary then in production did not
-- know the routines. The previous production release now contains 1991: it
-- knows both and accepts them with or without EXECUTE, and it reads a session
-- content blob row with a NULL value as a reference to the workspace's shared
-- value. This release requires the grant and stores tool catalog entries once
-- per workspace; from here the session storage pass deletes shared values no
-- session of the workspace names any more (docs/session-storage-lifecycle.md,
-- "Workspace content blobs"). Every configured application role gets the
-- grant, as provisioning does.
DO $workspace_content_collection_grant$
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
END $workspace_content_collection_grant$;
