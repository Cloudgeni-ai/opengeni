-- deployment-mode: rolling
-- One page of an organization's shared workspaces, newest first, for
-- `GET /v1/workspaces?view=page` (docs/http-api.md). Organization callers read
-- the inventory through list_organization_workspace_ids, which returns every
-- shared workspace, so each page re-reads the whole inventory.
--
-- opengeni_private.list_organization_workspace_page_v1 selects the page
-- itself, with the same authority check and the same exclusion of members'
-- personal workspaces (the organization_memberships.personal_workspace_id
-- pointer, read under the lifecycle marker, which is put back before it
-- returns). Keyset order (created_at, id) descending on
-- workspaces_account_created_idx (1893), so a page reads only its own rows
-- plus one. `p_workspace_ids` narrows it to an API key's workspace scope.
--
-- As 0937, 0978, 1060 and 1211 explain, the previous release rejects a
-- runtime EXECUTE grant on a definer it doesn't know, so this migration grants
-- nothing: until a later migration grants it, the API keeps reading the
-- complete inventory for each organization page.
SET LOCAL lock_timeout = '5s';

DO $organization_workspace_page$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.list_organization_workspace_page_v1(
      p_account_id uuid,
      p_after_created_at timestamptz,
      p_after_id uuid,
      p_workspace_ids uuid[],
      p_limit integer
    )
    RETURNS TABLE(workspace_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      previous_marker text := current_setting('opengeni.organization_tenancy_lifecycle', true);
    BEGIN
      IF p_account_id IS NULL
        OR p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
        OR opengeni_private.current_workspace_id() IS NOT NULL
      THEN
        RAISE EXCEPTION 'organization workspace inventory authority required'
          USING ERRCODE = '42501';
      END IF;
      IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
        RAISE EXCEPTION 'organization workspace page limit must be from 1 to 1000'
          USING ERRCODE = '22023';
      END IF;
      IF (p_after_created_at IS NULL) <> (p_after_id IS NULL) THEN
        RAISE EXCEPTION 'organization workspace page cursor needs both its time and its id'
          USING ERRCODE = '22023';
      END IF;

      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle',
        'organization_membership_lifecycle', true
      );

      -- Two statements, so each is planned as a range scan of the index.
      IF p_after_created_at IS NULL THEN
        RETURN QUERY
        SELECT workspace.id
        FROM workspaces workspace
        WHERE workspace.account_id = p_account_id
          AND (p_workspace_ids IS NULL OR workspace.id = ANY (p_workspace_ids))
          AND NOT EXISTS (
            SELECT 1
            FROM organization_memberships membership
            WHERE membership.account_id = p_account_id
              AND membership.personal_workspace_id = workspace.id
          )
        ORDER BY workspace.created_at DESC, workspace.id DESC
        LIMIT p_limit;
      ELSE
        RETURN QUERY
        SELECT workspace.id
        FROM workspaces workspace
        WHERE workspace.account_id = p_account_id
          AND (workspace.created_at, workspace.id) < (p_after_created_at, p_after_id)
          AND (p_workspace_ids IS NULL OR workspace.id = ANY (p_workspace_ids))
          AND NOT EXISTS (
            SELECT 1
            FROM organization_memberships membership
            WHERE membership.account_id = p_account_id
              AND membership.personal_workspace_id = workspace.id
          )
        ORDER BY workspace.created_at DESC, workspace.id DESC
        LIMIT p_limit;
      END IF;

      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(previous_marker, ''), true
      );
      RETURN;
    EXCEPTION WHEN OTHERS THEN
      PERFORM pg_catalog.set_config(
        'opengeni.organization_tenancy_lifecycle', coalesce(previous_marker, ''), true
      );
      RAISE;
    END
    $body$
  $definition$, data_schema);
END
$organization_workspace_page$;

REVOKE ALL ON FUNCTION opengeni_private.list_organization_workspace_page_v1(
  uuid, timestamptz, uuid, uuid[], integer
) FROM PUBLIC;

COMMENT ON FUNCTION opengeni_private.list_organization_workspace_page_v1(
  uuid, timestamptz, uuid, uuid[], integer
) IS 'One keyset page (newest first) of the content-free organization workspace inventory, optionally narrowed to given ids. Canonical personal-workspace pointers are excluded under exact account scope.';
