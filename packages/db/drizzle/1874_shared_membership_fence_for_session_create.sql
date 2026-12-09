-- deployment-mode: rolling
-- Session creation reads organization membership state under the
-- organization's membership advisory key; it never changes it. Membership
-- lifecycle writers (suspend, offboard, role changes, the owner/admin Only me
-- setting) hold that key exclusively, and readers such as external request
-- authentication hold it shared. Private and Site session creates held it
-- exclusively, so each create made every concurrent create and every
-- authenticated external request of the organization wait for it, and queued
-- them behind it whenever it itself waited for a reader.
--
-- Creates now hold the key shared. Two database-side takers inside the same
-- create transaction move to shared with them, so a create never asks to
-- upgrade a shared hold (two concurrent upgraders would deadlock):
--   - open_private_session_create_capability's non-blocking try, which only
--     makes sure the setting is read under the key when it is free;
--   - the Site audience insert trigger, which reads the organization's
--     private conversation policy for Site conversations.
-- Both bodies are otherwise identical to their current definitions.
--
-- Rolling: a previous binary still takes the key exclusively before these
-- run, and a transaction's own exclusive hold admits its shared request, so
-- the previous release behaves as before. Lifecycle writers stay exclusive,
-- so every read stays ordered against every membership change.
-- CREATE OR REPLACE keeps the owners and EXECUTE grants.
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
  PERFORM pg_catalog.pg_try_advisory_xact_lock_shared(pg_catalog.hashtextextended(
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

COMMENT ON FUNCTION open_private_session_create_capability(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_actor_subject_id text) IS 'Opens the exact transaction-local private-create capability (0311). Since 0323 a shared-workspace create additionally requires the enabled organization_private_session_settings row, read under the organization advisory fence when the caller already holds it (repaired TypeScript order) and otherwise unfenced after a non-blocking try so pre-0323 callers cannot deadlock; SQLSTATE 55000 means the owner/admin setting is disabled, every authority failure stays 42501. Since 1869 the actor may also be the built-in person (dev) of a local-access install. Since 1874 the fence is held shared, like every other reader of membership state.';

CREATE OR REPLACE FUNCTION bind_session_site_audience() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE parent sessions%ROWTYPE; conversation site_runtime_conversations%ROWTYPE;
  origin jsonb; enabled boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.site_access_root_id IS NOT NULL AND NEW.visibility IS DISTINCT FROM OLD.visibility THEN
      RAISE EXCEPTION 'Site conversations keep their viewer audience; publish an output to share it' USING ERRCODE='42501';
    END IF;
    IF ROW(NEW.site_id,NEW.site_access_root_id,NEW.site_viewer_principal,NEW.site_owner_subject_id)
      IS DISTINCT FROM ROW(OLD.site_id,OLD.site_access_root_id,OLD.site_viewer_principal,OLD.site_owner_subject_id)
    THEN RAISE EXCEPTION 'Site session audience is immutable' USING ERRCODE='42501'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.site_id IS NOT NULL OR NEW.site_access_root_id IS NOT NULL
    OR NEW.site_viewer_principal IS NOT NULL OR NEW.site_owner_subject_id IS NOT NULL
  THEN RAISE EXCEPTION 'Site audience is derived by the server' USING ERRCODE='42501'; END IF;
  IF NEW.parent_session_id IS NOT NULL THEN
    SELECT * INTO parent FROM sessions WHERE id=NEW.parent_session_id
      AND account_id=NEW.account_id AND workspace_id=NEW.workspace_id;
    IF parent.site_access_root_id IS NOT NULL THEN
      NEW.site_id:=parent.site_id; NEW.site_access_root_id:=parent.site_access_root_id;
      NEW.site_viewer_principal:=parent.site_viewer_principal;
      NEW.site_owner_subject_id:=parent.site_owner_subject_id;
      RETURN NEW;
    END IF;
  END IF;
  SELECT * INTO conversation FROM site_runtime_conversations
    WHERE session_id=NEW.id AND account_id=NEW.account_id AND workspace_id=NEW.workspace_id;
  IF FOUND THEN
    NEW.site_id:=conversation.site_id; NEW.site_access_root_id:=NEW.id;
    NEW.site_viewer_principal:=conversation.viewer_principal;
    IF conversation.viewer_principal LIKE 'user:%' THEN
      NEW.site_owner_subject_id:=substr(conversation.viewer_principal,6);
    END IF;
  ELSE
    origin:=NEW.metadata->'_opengeniSiteOrigin';
    IF jsonb_typeof(origin) IS DISTINCT FROM 'object' THEN RETURN NEW; END IF;
    -- Native ownership must already have been derived by the authority fence.
    -- Old console writers without private creation fail closed after migration.
    IF NEW.owner_subject_id IS NULL OR
      (NEW.parent_session_id IS NULL AND NEW.visibility<>'user_private') THEN
      RAISE EXCEPTION 'Private Site sessions require verified viewer ownership' USING ERRCODE='42501';
    END IF;
    NEW.site_id:=nullif(origin->>'siteId','')::uuid;
    NEW.site_access_root_id:=NEW.id; NEW.site_owner_subject_id:=NEW.owner_subject_id;
  END IF;
  IF current_setting('opengeni.site_session_audience_v1',true) IS DISTINCT FROM '1' THEN
    RAISE EXCEPTION 'Site session writer upgrade required' USING ERRCODE='55000';
  END IF;
  -- Guest/service execution is not an exception to the organization's private
  -- conversation policy. Native member creation already takes this lock first.
  -- Shared: this reads the policy, and its writers hold the key exclusively.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('organization-membership:'||NEW.account_id,0));
  enabled:=organization_private_sessions_enabled(NEW.account_id);
  IF NOT enabled AND NOT EXISTS(SELECT 1 FROM organization_memberships m
    WHERE m.account_id=NEW.account_id AND m.status='active'
      AND m.personal_workspace_id=NEW.workspace_id AND m.subject_id=NEW.site_owner_subject_id)
  THEN RAISE EXCEPTION 'Private Site conversations are disabled by organization policy' USING ERRCODE='P0793'; END IF;
  RETURN NEW;
END
$$;

DO $definer_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION bind_session_site_audience() SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$definer_search_path$;
