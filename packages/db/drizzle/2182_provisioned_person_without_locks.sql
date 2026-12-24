-- deployment-mode: rolling
-- With local access, a person who is already set up no longer takes row locks
-- each time access is resolved.
--
-- ensure_managed_human_personal_workspace locked the Personal workspace and the
-- organization membership FOR UPDATE on every call, until the caller's
-- transaction ended. With local access every unsigned request makes that call
-- for the same person, so requests waited for each other in one line, each
-- holding a database connection while it waited.
--
-- For the local person the routine now first checks, without locks, exactly what
-- the locked path checks. If all of it holds there is nothing left to write and
-- it returns the same row. Anything else (first setup, an unfinished membership,
-- a suspended or revoked one, a wrong workspace, foreign access, a missing
-- control row) goes on to the locked path, which is unchanged and decides and
-- reports as before. No caller writes afterwards on the strength of those locks:
-- they read the person's current grants in later statements.
--
-- Managed people always take the locked path. Its insert also fires the seat
-- trigger, which refuses while the person's account or organization is being
-- deleted, and its lock waits for a suspension in progress. Neither exists for
-- the local person.
--
-- Only the body changes; owner, grants, signature and search_path stay. Old and
-- new releases call it the same way. To undo, take the inserted block out in a
-- later migration.
SET LOCAL lock_timeout = '5s';

DO $provisioned_person_without_locks$
DECLARE
  routine regprocedure := pg_catalog.format(
    '%I.ensure_managed_human_personal_workspace(uuid,text,uuid)',
    pg_catalog.current_schema()
  )::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
  locked_path constant text := $locked$      SELECT * INTO workspace_row
      FROM workspaces candidate_workspace$locked$;
  without_locks constant text := $block$      -- The local person, already set up (2182): every check of the locked path
      -- below holds and nothing is left to write, so take no row lock. A managed
      -- person needs that path: its insert refuses during a deletion.
      IF local_identity AND EXISTS (
        SELECT 1 FROM workspaces candidate_workspace
        WHERE candidate_workspace.id = p_personal_workspace_id
          AND candidate_workspace.account_id = p_account_id
          AND candidate_workspace.external_source = 'opengeni:organization-membership'
          AND candidate_workspace.external_id = p_account_id::text || ':' || p_subject_id
      ) AND NOT EXISTS (
        SELECT 1 FROM workspaces conflicting_workspace
        WHERE conflicting_workspace.account_id = p_account_id
          AND conflicting_workspace.external_source = 'opengeni:organization-membership'
          AND conflicting_workspace.external_id = p_account_id::text || ':' || p_subject_id
          AND conflicting_workspace.id <> p_personal_workspace_id
      ) AND NOT EXISTS (
        SELECT 1 FROM workspace_memberships personal_access
        WHERE personal_access.workspace_id = p_personal_workspace_id
          AND NOT (personal_access.subject_id = p_subject_id
          AND personal_access.account_id = p_account_id
          AND personal_access.role = 'member'
          AND personal_access.permissions @> personal_workspace_owner_permissions()
          AND personal_workspace_owner_permissions() @> personal_access.permissions)
      ) THEN
        PERFORM pg_catalog.set_config(
          'opengeni.workspace_id', p_personal_workspace_id::text, true
        );
        PERFORM pg_catalog.set_config(
          'opengeni.organization_tenancy_lifecycle',
          'managed_human_provisioning',
          true
        );
        SELECT * INTO membership_row
        FROM organization_memberships current_membership
        WHERE current_membership.account_id = p_account_id
          AND current_membership.subject_id = p_subject_id
          AND current_membership.status = 'active'
          AND current_membership.personal_workspace_id = p_personal_workspace_id
          AND EXISTS (
            SELECT 1 FROM workspace_inference_controls control_row
            WHERE control_row.workspace_id = p_personal_workspace_id
              AND control_row.account_id = p_account_id
          );
        PERFORM pg_catalog.set_config(
          'opengeni.workspace_id', coalesce(previous_workspace_id, ''), true
        );
        PERFORM pg_catalog.set_config(
          'opengeni.organization_tenancy_lifecycle',
          coalesce(previous_lifecycle_marker, ''),
          true
        );
        IF membership_row.id IS NOT NULL THEN
          organization_membership_id := membership_row.id;
          personal_workspace_id := membership_row.personal_workspace_id;
          RETURN NEXT;
          RETURN;
        END IF;
      END IF;

$block$;
BEGIN
  IF pg_catalog.array_length(pg_catalog.string_to_array(definition, locked_path), 1)
    IS DISTINCT FROM 2
  THEN
    RAISE EXCEPTION '% does not lock the Personal workspace where 2182 expects it', routine;
  END IF;
  EXECUTE pg_catalog.replace(definition, locked_path, without_locks || locked_path);
END;
$provisioned_person_without_locks$;
