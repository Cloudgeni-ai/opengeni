-- deployment-mode: rolling
-- One page of an organization's shared workspaces, newest first, for
-- `GET /v1/workspaces?view=page` (docs/http-api.md). Organization callers read
-- the inventory through list_organization_workspace_ids, which returns every
-- shared workspace, so each page re-read the whole inventory. This capability
-- selects the page itself, with the same authority check and the same
-- exclusion of members' personal workspaces: keyset order (created_at, id)
-- descending on workspaces_account_created_idx (the previous migration), so a
-- page reads only its own rows plus one. `p_workspace_ids` narrows it to an
-- API key's workspace scope.
--
-- Rolling: a new function; the previous release never calls it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE FUNCTION list_organization_workspace_page(
  p_account_id uuid,
  p_after_created_at timestamptz,
  p_after_id uuid,
  p_workspace_ids uuid[],
  p_limit integer
) RETURNS TABLE(workspace_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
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
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_lifecycle, ''), true
  );
  RETURN;
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_lifecycle, ''), true
  );
  RAISE;
END
$$;

-- Pin the definer's path with pg_temp last, so a caller's temporary objects
-- never stand in for the ones it names.
DO $definer_search_path$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION list_organization_workspace_page(uuid, timestamptz, uuid, uuid[], integer) SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END
$definer_search_path$;

REVOKE ALL ON FUNCTION list_organization_workspace_page(uuid, timestamptz, uuid, uuid[], integer) FROM PUBLIC;

DO $grants$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION list_organization_workspace_page(uuid, timestamptz, uuid, uuid[], integer) TO %I',
      application_role
    );
  END LOOP;
END
$grants$;

COMMENT ON FUNCTION list_organization_workspace_page(uuid, timestamptz, uuid, uuid[], integer) IS 'One keyset page (newest first) of the content-free organization workspace inventory, optionally narrowed to given ids. Canonical personal-workspace pointers are excluded under exact account scope.';
