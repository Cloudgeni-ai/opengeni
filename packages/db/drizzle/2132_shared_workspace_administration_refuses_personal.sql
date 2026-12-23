-- deployment-mode: rolling
-- Organization administration of a shared workspace always refuses a Personal
-- one. The check read organization_memberships without opening the lifecycle
-- its row security asks for, so under a database owner that row security binds
-- (docs/force-rls-migration-backfills.md) its result depended on which
-- memberships that owner happened to see.
--
-- It now opens the membership lifecycle for its own reads and puts the previous
-- value back before it returns. A workspace passes only when its row is
-- visible, it doesn't carry the identity every Personal workspace is created
-- with, and no membership points at it. The identity needs no other row; the
-- pointer covers a Personal workspace from before the identity existed. The
-- actor is read FOR SHARE, which row security allows only while the lifecycle
-- is open, so the check refuses if it isn't.
--
-- Same signature, owner, grants, search path and errors, so the previous release
-- uses it unchanged. The search path names the installation's own schema.

DO $migration$
BEGIN
  EXECUTE pg_catalog.format($definition$
CREATE OR REPLACE FUNCTION opengeni_private.assert_organization_shared_workspace_administrator(
  p_account_id uuid,
  p_workspace_id uuid,
  p_actor_subject_id text
)
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
AS $function$
DECLARE
  previous_lifecycle text := pg_catalog.current_setting(
    'opengeni.organization_tenancy_lifecycle', true
  );
BEGIN
  IF p_account_id IS NULL
    OR p_workspace_id IS NULL
    OR p_actor_subject_id IS NULL
    OR p_actor_subject_id NOT LIKE 'user:%%'
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
    OR p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
  THEN
    RAISE EXCEPTION 'organization shared-workspace administration authority is invalid'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize role/personal-workspace changes with this transaction. The lock
  -- has no row-level dependency and therefore keeps the canonical lifecycle
  -- ordering intact.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || p_account_id::text, 0
  ));

  -- An error below takes this setting back with everything else it undoes.
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle',
    'organization_membership_lifecycle', true
  );

  PERFORM 1
  FROM organization_memberships actor
  WHERE actor.account_id = p_account_id
    AND actor.subject_id = p_actor_subject_id
    AND actor.status = 'active'
    AND actor.role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization administration required' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM workspaces workspace
    WHERE workspace.account_id = p_account_id
      AND workspace.id = p_workspace_id
      AND workspace.external_source IS DISTINCT FROM 'opengeni:organization-membership'
      AND NOT EXISTS (
        SELECT 1
        FROM organization_memberships membership
        WHERE membership.account_id = p_account_id
          AND membership.personal_workspace_id = workspace.id
      )
  ) THEN
    -- Cross-organization, missing, and Personal workspaces intentionally share
    -- one non-enumerating result.
    RAISE EXCEPTION 'shared workspace not found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_lifecycle, ''), true
  );
END
$function$;
$definition$, pg_catalog.current_schema());
END
$migration$;
