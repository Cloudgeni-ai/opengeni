-- deployment-mode: rolling
-- Only me chats on a local-access install (OPENGENI_PRODUCT_ACCESS_MODE=local,
-- the Helm chart's default and the single-node profile). That install has one
-- built-in person, subject `dev` of the `opengeni:local`/`default`
-- organization, with an active organization membership and owner access to
-- the Local workspace. The private-create capability admitted only `user:%`
-- managed people and active external owning people, so every Only me create
-- there failed with 42501.
--
-- The capability now also admits exactly that built-in local person, using
-- the same identity test as ensure_managed_human_personal_workspace (1231):
-- subject `dev`, which must also be the transaction's subject, in the account
-- whose external identity is `opengeni:local`/`default`. Only the local access
-- bootstrap creates that account, so hosted and managed organizations are
-- unaffected; every other check (organization membership, workspace access,
-- the owner/admin Only me setting, the session insert guard) is unchanged.
--
-- Body otherwise identical to the current definition. Additive for the
-- previous release: it admits a caller it used to refuse and refuses nothing
-- it used to admit. CREATE OR REPLACE keeps the owner and EXECUTE grants.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE OR REPLACE FUNCTION open_private_session_create_capability(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_actor_subject_id text)
 RETURNS TABLE(capability_id uuid, owner_membership_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  new_capability_id uuid := pg_catalog.gen_random_uuid();
  actor_membership_id uuid;
  actor_personal_workspace boolean;
  workspace_access_id uuid;
  previous_lifecycle text := pg_catalog.current_setting(
    'opengeni.organization_tenancy_lifecycle', true
  );
BEGIN
  IF p_account_id IS NULL OR p_workspace_id IS NULL OR p_session_id IS NULL
    OR p_actor_subject_id IS NULL OR (
      p_actor_subject_id NOT LIKE 'user:%'
      AND NOT opengeni_private.active_external_owning_subject(p_account_id, p_actor_subject_id)
      AND NOT (
        p_actor_subject_id = 'dev'
        AND EXISTS (
          SELECT 1 FROM managed_accounts account_row
          WHERE account_row.id = p_account_id
            AND account_row.external_source = 'opengeni:local'
            AND account_row.external_id = 'default'
        )
      )
    )
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
    OR p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
    OR NOT session_tenancy_product_activated(p_account_id, 1)
  THEN
    RAISE EXCEPTION 'private session create authority required' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || p_account_id::text, 0
  ));
  PERFORM 1 FROM workspace_inference_controls control
  WHERE control.account_id = p_account_id AND control.workspace_id = p_workspace_id
  FOR SHARE;
  PERFORM 1 FROM workspaces workspace
  WHERE workspace.account_id = p_account_id AND workspace.id = p_workspace_id
  FOR KEY SHARE;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle',
    'private_session_create_authority', true
  );
  SELECT membership.id, membership.personal_workspace_id = p_workspace_id
  INTO actor_membership_id, actor_personal_workspace
  FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = p_actor_subject_id
    AND membership.status = 'active'
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'private session create authority required' USING ERRCODE = '42501';
  END IF;
  IF NOT actor_personal_workspace THEN
    SELECT access.id INTO workspace_access_id
    FROM workspace_memberships access
    WHERE access.account_id = p_account_id
      AND access.workspace_id = p_workspace_id
      AND access.subject_id = p_actor_subject_id
    FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'private session create authority required' USING ERRCODE = '42501';
    END IF;
    IF NOT organization_private_sessions_enabled(p_account_id) THEN
      RAISE EXCEPTION
        'private sessions are not enabled for this organization''s shared workspaces'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  PERFORM pg_catalog.set_config(
    'opengeni.private_session_create_lifecycle', 'private_session_create', true
  );
  INSERT INTO private_session_create_capabilities (
    backend_pid, transaction_id, capability_id, account_id, workspace_id,
    session_id, actor_subject_id, owner_membership_id
  ) VALUES (
    pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
    new_capability_id, p_account_id, p_workspace_id, p_session_id,
    p_actor_subject_id, actor_membership_id
  );
  PERFORM pg_catalog.set_config(
    'opengeni.private_session_create_capability', new_capability_id::text, true
  );
  capability_id := new_capability_id;
  owner_membership_id := actor_membership_id;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_lifecycle, ''), true
  );
  RETURN NEXT;
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_lifecycle, ''), true
  );
  RAISE;
END
$function$;


DO $definer_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION open_private_session_create_capability(uuid, uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$definer_search_path$;

COMMENT ON FUNCTION open_private_session_create_capability(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_actor_subject_id text) IS 'Opens the exact transaction-local private-create capability (0311). Since 0323 a shared-workspace create additionally requires the enabled organization_private_session_settings row, read under the organization advisory fence when the caller already holds it (repaired TypeScript order) and otherwise unfenced after a non-blocking try so pre-0323 callers cannot deadlock; SQLSTATE 55000 means the owner/admin setting is disabled, every authority failure stays 42501. Since 1869 the actor may also be the built-in person (dev) of a local-access install.';
