-- deployment-mode: rolling
-- A command that takes access away reaches every session it has to, also when
-- the owner of these routines does not bypass row security.
--
-- They run as the database owner with the administrator as the acting subject,
-- so the restrictive session policies hide sessions from an owner without
-- BYPASSRLS, and with a session every row that hangs on it:
--
--   * suspend, offboard and leave (organization_membership_command and its
--     preparation) opened nothing for private sessions, and skipped them all;
--   * removal from a workspace, and a change of who may use a connected machine,
--     opened the session tenancy fence, which admits private sessions but not
--     the ones started from an app.
--
-- Nothing raised. Turns, calls, goals, updates and schedules in those sessions
-- went on, and the sessions kept their authority epoch or their machine.
--
-- Each routine now holds a maintenance claim that admits its owner to every
-- session, from before it first reads one until it returns. An owner with
-- BYPASSRLS writes no claim and does what it did before. An exception rolls
-- the claim back with the routine.
--
-- Each replacement must match its routine exactly once, so a routine that
-- another migration changed at the same place stops this one instead of losing
-- that change. Owner, grants and pinned search_path stay as they are.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
VALUES (
  'access_change',
  pg_catalog.format('visibility:%I.%I', current_schema(), 'sessions'))
ON CONFLICT DO NOTHING;

DO $access_change_claim$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      ('organization_membership_command(jsonb)', $old$
  workspace_id_value uuid;
BEGIN
$old$, $new$
  workspace_id_value uuid;
  every_session_claim uuid;
  command_result jsonb;
BEGIN
$new$),
      ('organization_membership_command(jsonb)', $old$
  -- Match the command's existing account-wide workspace prefix before the new
  -- task/session suffix.$old$, $new$
  -- 2121: the member's private sessions, for this routine and the one it calls.
  every_session_claim := opengeni_private.maintenance_claim_open('access_change');

  -- Match the command's existing account-wide workspace prefix before the new
  -- task/session suffix.$new$),
      ('organization_membership_command(jsonb)', $old$
  ORDER BY membership.id
  FOR UPDATE;

  RETURN organization_membership_command_0263(p_command);
$old$, $new$
  ORDER BY membership.id
  FOR UPDATE;

  command_result := organization_membership_command_0263(p_command);
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  RETURN command_result;
$new$),
      ('prepare_organization_membership_protocol_settlements(jsonb)', $old$
  result jsonb := '[]'::jsonb;
$old$, $new$
  every_session_claim uuid;
  result jsonb := '[]'::jsonb;
$new$),
      ('prepare_organization_membership_protocol_settlements(jsonb)', $old$
        PERFORM 1;
  END IF;
  FOR workspace_id_value IN
$old$, $new$
        PERFORM 1;
  END IF;
  -- 2121: the member's private sessions.
  every_session_claim := opengeni_private.maintenance_claim_open('access_change');
  FOR workspace_id_value IN
$new$),
      ('prepare_organization_membership_protocol_settlements(jsonb)', $old$
    'opengeni.workspace_id', COALESCE(previous_workspace, ''), true
  );
  RETURN result;
$old$, $new$
    'opengeni.workspace_id', COALESCE(previous_workspace, ''), true
  );
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  RETURN result;
$new$),
      ('prepare_workspace_membership_removal_settlements(jsonb)', $old$
  removal_fenced_access_id uuid;
$old$, $new$
  removal_fenced_access_id uuid;
  every_session_claim uuid;
$new$),
      ('prepare_workspace_membership_removal_settlements(jsonb)', $old$
  removal_fenced_access_id := opengeni_private.open_session_tenancy_fenced_access(session_tenancy_fence_target_schema());
$old$, $new$
  removal_fenced_access_id := opengeni_private.open_session_tenancy_fenced_access(session_tenancy_fence_target_schema());
  -- 2121: the fence does not admit the member's app sessions.
  every_session_claim := opengeni_private.maintenance_claim_open('access_change');
$new$),
      ('prepare_workspace_membership_removal_settlements(jsonb)', $old$
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_membership_lifecycle, ''), true
  );
  RETURN result;
$old$, $new$
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_membership_lifecycle, ''), true
  );
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  RETURN result;
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
  removal_fenced_access_id uuid;
$old$, $new$
  removal_fenced_access_id uuid;
  every_session_claim uuid;
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
  removal_fenced_access_id := opengeni_private.open_session_tenancy_fenced_access(session_tenancy_fence_target_schema());
$old$, $new$
  removal_fenced_access_id := opengeni_private.open_session_tenancy_fenced_access(session_tenancy_fence_target_schema());
  -- 2121: the fence does not admit the member's app sessions.
  every_session_claim := opengeni_private.maintenance_claim_open('access_change');
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
    RETURN pg_catalog.jsonb_build_object('removed', false);
$old$, $new$
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = every_session_claim;
    RETURN pg_catalog.jsonb_build_object('removed', false);
$new$),
      ('workspace_membership_removal_command(jsonb)', $old$
  RETURN pg_catalog.jsonb_build_object(
    'removed', true,
$old$, $new$
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  RETURN pg_catalog.jsonb_build_object(
    'removed', true,
$new$),
      ('connected_machine_audience_inventory(uuid,uuid,uuid,text,text,boolean)', $old$
  inventory_capability_id uuid;
BEGIN
$old$, $new$
  inventory_capability_id uuid;
  every_session_claim uuid;
BEGIN
$new$),
      ('connected_machine_audience_inventory(uuid,uuid,uuid,text,text,boolean)', $old$
  inventory_capability_id := opengeni_private.open_session_tenancy_fence_inventory(
$old$, $new$
  -- 2121: the inventory read does not admit app sessions.
  every_session_claim := opengeni_private.maintenance_claim_open('access_change');
  inventory_capability_id := opengeni_private.open_session_tenancy_fence_inventory(
$new$),
      ('connected_machine_audience_inventory(uuid,uuid,uuid,text,text,boolean)', $old$
  inventory_capability_id := NULL;
  RETURN pg_catalog.jsonb_build_object(
$old$, $new$
  inventory_capability_id := NULL;
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
  RETURN pg_catalog.jsonb_build_object(
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
  fence_inventory_id uuid;
$old$, $new$
  fence_inventory_id uuid;
  every_session_claim uuid;
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
  ORDER BY sandbox.created_at, sandbox.id LIMIT 1;
  fence_inventory_id := opengeni_private.open_session_tenancy_fence_inventory(
$old$, $new$
  ORDER BY sandbox.created_at, sandbox.id LIMIT 1;
  -- 2121: neither the inventory nor the fence admits app sessions.
  every_session_claim := opengeni_private.maintenance_claim_open('access_change');
  fence_inventory_id := opengeni_private.open_session_tenancy_fence_inventory(
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
  IF inventory IS NOT NULL THEN
$old$, $new$
  IF inventory IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = every_session_claim;
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
  IF inventory ? 'refusal' OR NOT (inventory ->> 'ready')::boolean THEN
$old$, $new$
  IF inventory ? 'refusal' OR NOT (inventory ->> 'ready')::boolean THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = every_session_claim;
$new$),
      ('change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', $old$
  fenced_access_capability_id := NULL;
$old$, $new$
  fenced_access_capability_id := NULL;
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = every_session_claim;
$new$)
    ) AS edits(signature, old_text, new_text)
  LOOP
    -- Resolve in this deployment's own data schema: a dedicated-schema
    -- migration run also carries `public` on its search path.
    routine := pg_catalog.to_regprocedure(
      pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || edit.signature
    );
    IF routine IS NULL THEN
      RAISE EXCEPTION '% is missing', edit.signature USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.strpos(definition, edit.new_text) > 0;
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, edit.old_text, ''))
      <> pg_catalog.length(edit.old_text)
    THEN
      RAISE EXCEPTION '% is not the expected definition', edit.signature
        USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, edit.old_text, edit.new_text);
  END LOOP;
END
$access_change_claim$;

-- The same trap where a turn that writes to its workspace asks whether the
-- person it runs for still belongs to the organization: the owner saw no
-- membership row, and "no membership" is not refused, so a suspended person's
-- turn could go on writing. The routine still reads one row of the caller's own
-- organization, now under the setting that shows it to its owner.
DO $writer_grant$
BEGIN
  EXECUTE pg_catalog.format($definition$
CREATE OR REPLACE FUNCTION %1$I.resolve_workspace_writer_grant_identity(
  p_account_id uuid, p_subject_id text
) RETURNS TABLE(membership_id uuid, membership_status text, authorization_revision bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, %1$I, pg_temp
AS $function$
DECLARE
  previous_lifecycle text :=
    pg_catalog.current_setting('opengeni.organization_tenancy_lifecycle', true);
BEGIN
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'personal_resource_grant_management', true);
  RETURN QUERY
  SELECT membership.id, membership.status, membership.authorization_revision
  FROM %1$I.organization_memberships membership
  WHERE p_account_id IS NOT NULL
    AND p_subject_id IS NOT NULL
    AND membership.account_id = p_account_id
    -- Tenant fence: a caller can only resolve grants inside the organization
    -- its own RLS context already establishes.
    AND membership.account_id = opengeni_private.current_account_id()
    AND membership.subject_id = p_subject_id;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_lifecycle, ''), true);
END
$function$;
$definition$, pg_catalog.current_schema());
END
$writer_grant$;
