-- deployment-mode: rolling
-- The organization administration directory works at any organization size.
--
-- get_organization_administration_overview refused the whole projection with
-- SQLSTATE 54000 once an organization had more than 500 shared workspaces or
-- one of them had more than 1000 access rows (0311/0350), so an organization
-- past either size could not open its administration overview, and every
-- caller that used the overview as its organization-administrator check
-- (Codex, model providers and defaults, session administration, subscription
-- access, OAuth setup) failed with it. The bound protected against unbounded
-- result sets and slow projections. This keeps that protection by bounding
-- each answer instead of refusing it:
--
--   * The overview returns the organization, the role catalog, the number of
--     shared workspaces (workspaceCount) and one page of them in name order.
--     Each workspace carries its access count (memberCount) and one page of its
--     roster. `next` and a workspace's `membersNext` are the keyset positions
--     after the last returned workspace or access row, or null at the end.
--   * A caller asks for a page through the transaction-local setting
--     opengeni.organization_administration_page, a JSON object with:
--       limit                     workspaces per page, 0..200 (default 200)
--       after {name, id}          the previous page's `next`
--       query                     case-insensitive workspace-name substring
--       workspaceId               only this shared workspace
--       memberLimit               access rows per workspace, 0..200 (default 100)
--       memberAfter {key, id}     a workspace's `membersNext` (needs workspaceId)
--       organizationMembershipId  only this organization member's access
--       subjectId                 only this subject's access (not with the above)
--     The function reads and clears the setting before any other work, so a
--     request applies to exactly one call. Unknown fields or invalid values
--     raise 22023; an unknown organizationMembershipId raises P0002. With no
--     setting (the previous release, and authority-only callers that ask for
--     limit 0) it answers the first page with the defaults. The previous
--     release reads only organization, roles and workspaces[].members, which
--     keep their shapes and stay within its 500/1000 response bounds.
--   * Page parameters go through a setting rather than new arguments because a
--     new runtime definer takes two releases (docs/migrations-expand-contract.md),
--     while replacing this known routine's body keeps its grant and contract.
--
-- list_organization_administration_members embedded every shared-workspace
-- grant of every member. It now embeds at most the first 50 in name order and
-- adds sharedWorkspaceCount, so one member with many grants cannot fail or
-- inflate the people list. Its 1000-member refusal stays, and the API now
-- answers it with a classified 422 limit_exceeded instead of a 500.
--
-- 1700 and 1701 add the indexes the paged reads use; until they exist the
-- reads are correct, only slower for very large organizations.
SET LOCAL lock_timeout = '5s';

DO $organization_directory_pages$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION get_organization_administration_overview(p_account_id uuid, p_actor_subject_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $body$
DECLARE
  actor organization_memberships%ROWTYPE;
  request_text text := nullif(
    pg_catalog.current_setting('opengeni.organization_administration_page', true), ''
  );
  request jsonb := '{}'::jsonb;
  page_limit integer := 200;
  member_limit integer := 100;
  after_name text;
  after_id uuid;
  member_after_key text;
  member_after_id uuid;
  name_query text;
  only_workspace uuid;
  only_membership uuid;
  only_subject text;
  workspace_total integer;
  page_workspaces jsonb;
  page_next jsonb;
BEGIN
  -- A page request applies to this one call only.
  PERFORM pg_catalog.set_config('opengeni.organization_administration_page', '', true);
  IF p_account_id IS NULL
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
    OR p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
  THEN
    RAISE EXCEPTION 'organization administration authority required' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle',
    'organization_membership_lifecycle', true
  );
  PERFORM 1 FROM managed_accounts account WHERE account.id = p_account_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO actor FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = p_actor_subject_id FOR SHARE;
  IF NOT FOUND OR actor.status <> 'active' OR actor.role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'organization administration required' USING ERRCODE = '42501';
  END IF;

  IF request_text IS NOT NULL THEN
    BEGIN
      request := request_text::jsonb;
      IF pg_catalog.jsonb_typeof(request) <> 'object'
        OR EXISTS (
          SELECT 1 FROM pg_catalog.jsonb_object_keys(request) field
          WHERE field NOT IN ('limit', 'after', 'query', 'workspaceId', 'memberLimit',
            'memberAfter', 'organizationMembershipId', 'subjectId')
        )
      THEN
        RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
      END IF;
      IF request ? 'limit' THEN
        IF pg_catalog.jsonb_typeof(request->'limit') <> 'number' THEN
          RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
        END IF;
        page_limit := (request->>'limit')::integer;
      END IF;
      IF request ? 'memberLimit' THEN
        IF pg_catalog.jsonb_typeof(request->'memberLimit') <> 'number' THEN
          RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
        END IF;
        member_limit := (request->>'memberLimit')::integer;
      END IF;
      IF request->'after' IS NOT NULL AND request->'after' <> 'null'::jsonb THEN
        after_name := request->'after'->>'name';
        after_id := (request->'after'->>'id')::uuid;
        IF after_name IS NULL OR after_id IS NULL
          OR pg_catalog.jsonb_typeof(request->'after'->'name') <> 'string'
        THEN
          RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
        END IF;
      END IF;
      IF request->'memberAfter' IS NOT NULL AND request->'memberAfter' <> 'null'::jsonb THEN
        member_after_key := request->'memberAfter'->>'key';
        member_after_id := (request->'memberAfter'->>'id')::uuid;
        IF member_after_key IS NULL OR member_after_id IS NULL
          OR pg_catalog.jsonb_typeof(request->'memberAfter'->'key') <> 'string'
        THEN
          RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
        END IF;
      END IF;
      IF request->'query' IS NOT NULL AND request->'query' <> 'null'::jsonb THEN
        IF pg_catalog.jsonb_typeof(request->'query') <> 'string' THEN
          RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
        END IF;
        name_query := nullif(pg_catalog.lower(pg_catalog.btrim(request->>'query')), '');
      END IF;
      IF request->'workspaceId' IS NOT NULL AND request->'workspaceId' <> 'null'::jsonb THEN
        only_workspace := (request->>'workspaceId')::uuid;
      END IF;
      IF request->'organizationMembershipId' IS NOT NULL
        AND request->'organizationMembershipId' <> 'null'::jsonb
      THEN
        only_membership := (request->>'organizationMembershipId')::uuid;
      END IF;
      IF request->'subjectId' IS NOT NULL AND request->'subjectId' <> 'null'::jsonb THEN
        IF pg_catalog.jsonb_typeof(request->'subjectId') <> 'string'
          OR only_membership IS NOT NULL
        THEN
          RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
        END IF;
        only_subject := request->>'subjectId';
      END IF;
    EXCEPTION WHEN data_exception THEN
      RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
    END;
    IF page_limit IS NULL OR page_limit < 0 OR page_limit > 200
      OR member_limit IS NULL OR member_limit < 0 OR member_limit > 200
      OR pg_catalog.length(name_query) > 120
      OR pg_catalog.length(after_name) > 1024
      OR pg_catalog.length(member_after_key) > 4096
      OR pg_catalog.length(only_subject) > 1024
      OR (member_after_id IS NOT NULL AND only_workspace IS NULL)
    THEN
      RAISE EXCEPTION 'invalid page' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF only_membership IS NOT NULL THEN
    SELECT membership.subject_id INTO only_subject FROM organization_memberships membership
    WHERE membership.account_id = p_account_id AND membership.id = only_membership;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'organization member not found' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  SELECT pg_catalog.count(*)::integer INTO workspace_total
  FROM workspaces workspace
  WHERE workspace.account_id = p_account_id
    AND NOT EXISTS (
      SELECT 1 FROM organization_memberships personal_owner
      WHERE personal_owner.account_id = p_account_id
        AND personal_owner.personal_workspace_id = workspace.id
    );

  WITH candidates AS MATERIALIZED (
    SELECT workspace.id, workspace.name, workspace.slug, workspace.created_at,
      workspace.updated_at, pg_catalog.lower(workspace.name) AS sort_name
    FROM workspaces workspace
    WHERE workspace.account_id = p_account_id
      AND page_limit > 0
      AND (only_workspace IS NULL OR workspace.id = only_workspace)
      AND (name_query IS NULL OR pg_catalog.strpos(pg_catalog.lower(workspace.name), name_query) > 0)
      AND (after_id IS NULL
        OR (pg_catalog.lower(workspace.name), workspace.id) > (after_name, after_id))
      AND NOT EXISTS (
        SELECT 1 FROM organization_memberships personal_owner
        WHERE personal_owner.account_id = p_account_id
          AND personal_owner.personal_workspace_id = workspace.id
      )
    ORDER BY pg_catalog.lower(workspace.name), workspace.id
    LIMIT page_limit + 1
  ), numbered AS (
    SELECT candidate.*, pg_catalog.row_number() OVER (
      ORDER BY candidate.sort_name, candidate.id
    ) AS position
    FROM candidates candidate
  ), page AS (
    SELECT numbered.* FROM numbered WHERE numbered.position <= page_limit
  ), rostered AS (
    SELECT page.*,
      (SELECT pg_catalog.count(*)::integer FROM workspace_memberships access
       WHERE access.workspace_id = page.id AND access.account_id = p_account_id) AS member_count,
      roster.members, roster.members_next
    FROM page
    CROSS JOIN LATERAL (
      SELECT
        coalesce(pg_catalog.jsonb_agg(entry.member ORDER BY entry.sort_key, entry.id)
          FILTER (WHERE entry.position <= member_limit), '[]'::jsonb) AS members,
        (pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('key', entry.sort_key, 'id', entry.id))
          FILTER (WHERE entry.position = member_limit AND entry.fetched > member_limit)
        ) -> 0 AS members_next
      FROM (
        SELECT ranked.*, pg_catalog.row_number() OVER (
          ORDER BY ranked.sort_key, ranked.id
        ) AS position, pg_catalog.count(*) OVER () AS fetched
        FROM (
          SELECT access.id,
            pg_catalog.lower(coalesce(auth_user.name, auth_user.email, access.subject_label,
              access.subject_id)) AS sort_key,
            pg_catalog.jsonb_build_object(
              'membershipId', access.id,
              'organizationMembershipId', org_member.id,
              'subjectId', access.subject_id,
              'name', auth_user.name,
              'email', auth_user.email,
              'subjectLabel', CASE
                WHEN org_member.id IS NULL THEN access.subject_label
                ELSE coalesce(auth_user.name, auth_user.email)
              END,
              'principalKind', CASE WHEN org_member.id IS NULL THEN 'service' ELSE 'human' END,
              'organizationRole', org_member.role,
              'role', opengeni_private.workspace_member_role(access.role, access.permissions),
              'permissions', access.permissions,
              'createdAt', access.created_at,
              'updatedAt', access.updated_at
            ) AS member
          FROM workspace_memberships access
          LEFT JOIN organization_memberships org_member
            ON org_member.account_id = p_account_id
           AND org_member.subject_id = access.subject_id
          LEFT JOIN auth_users auth_user
            ON pg_catalog.left(access.subject_id, 5) = 'user:'
           AND auth_user.id = pg_catalog.substr(access.subject_id, 6)
          WHERE access.workspace_id = page.id
            AND access.account_id = p_account_id
            AND member_limit > 0
            AND (only_subject IS NULL OR access.subject_id = only_subject)
            AND (member_after_id IS NULL
              OR (pg_catalog.lower(coalesce(auth_user.name, auth_user.email, access.subject_label,
                access.subject_id)), access.id) > (member_after_key, member_after_id))
          ORDER BY sort_key, id
          LIMIT member_limit + 1
        ) ranked
      ) entry
    ) roster
  )
  SELECT
    coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'id', rostered.id, 'name', rostered.name, 'slug', rostered.slug,
      'createdAt', rostered.created_at, 'updatedAt', rostered.updated_at,
      'memberCount', rostered.member_count,
      'members', rostered.members,
      'membersNext', rostered.members_next
    ) ORDER BY rostered.position), '[]'::jsonb),
    CASE WHEN (SELECT pg_catalog.count(*) FROM candidates) > page_limit THEN
      (SELECT pg_catalog.jsonb_build_object('name', last_page.sort_name, 'id', last_page.id)
       FROM page last_page WHERE last_page.position = page_limit)
    END
  INTO page_workspaces, page_next
  FROM rostered;

  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'organization', pg_catalog.jsonb_build_object(
        'id', account.id, 'name', account.name,
        'createdAt', account.created_at, 'updatedAt', account.updated_at
      ),
      'roles', pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'role', 'viewer', 'label', 'Viewer',
          'description', 'Can view shared workspace sessions, files, and approved knowledge.',
          'permissions', opengeni_private.workspace_member_role_permissions('viewer')
        ),
        pg_catalog.jsonb_build_object(
          'role', 'member', 'label', 'Member',
          'description', 'Can create sessions and contribute shared workspace content.',
          'permissions', opengeni_private.workspace_member_role_permissions('member')
        ),
        pg_catalog.jsonb_build_object(
          'role', 'admin', 'label', 'Workspace admin',
          'description', 'Can manage shared workspace settings, access, and integrations.',
          'permissions', opengeni_private.workspace_member_role_permissions('admin')
        )
      ),
      'workspaceCount', workspace_total,
      'workspaces', page_workspaces,
      'next', page_next
    )
    FROM managed_accounts account WHERE account.id = p_account_id
  );
END
$body$;
$definition$, '{{schema}}', data_schema);

  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION list_organization_administration_members(p_account_id uuid, p_actor_subject_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $body$
DECLARE
  actor organization_memberships%ROWTYPE;
  result jsonb;
BEGIN
  IF p_account_id IS NULL
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
    OR p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
  THEN
    RAISE EXCEPTION 'organization member authority required' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle',
    'organization_membership_lifecycle', true
  );
  SELECT * INTO actor FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = p_actor_subject_id;
  IF NOT FOUND OR actor.status <> 'active' OR actor.role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'organization administration required' USING ERRCODE = '42501';
  END IF;
  IF (SELECT count(*) FROM organization_memberships WHERE account_id = p_account_id) > 1000 THEN
    RAISE EXCEPTION 'organization member inventory exceeds the bounded projection'
      USING ERRCODE = '54000';
  END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'id', membership.id,
      'organizationId', membership.account_id,
      'subjectId', membership.subject_id,
      'name', auth_user.name,
      'email', auth_user.email,
      'role', membership.role,
      'status', membership.status,
      'authorizationRevision', membership.authorization_revision,
      'sharedWorkspaceAccess', coalesce((
        SELECT pg_catalog.jsonb_agg(preview.grant_entry ORDER BY preview.sort_name, preview.id)
        FROM (
          SELECT workspace.id, pg_catalog.lower(workspace.name) AS sort_name,
            pg_catalog.jsonb_build_object(
              'workspaceId', workspace.id,
              'workspaceName', workspace.name,
              'membershipId', access.id,
              'role', opengeni_private.workspace_member_role(access.role, access.permissions),
              'updatedAt', access.updated_at
            ) AS grant_entry
          FROM workspace_memberships access
          JOIN workspaces workspace ON workspace.id = access.workspace_id
          WHERE access.account_id = p_account_id
            AND access.subject_id = membership.subject_id
            AND NOT EXISTS (
              SELECT 1 FROM organization_memberships personal_owner
              WHERE personal_owner.account_id = p_account_id
                AND personal_owner.personal_workspace_id = workspace.id
            )
          ORDER BY pg_catalog.lower(workspace.name), workspace.id
          LIMIT 50
        ) preview
      ), '[]'::jsonb),
      'sharedWorkspaceCount', (
        SELECT pg_catalog.count(*)::integer
        FROM workspace_memberships access
        WHERE access.account_id = p_account_id
          AND access.subject_id = membership.subject_id
          AND NOT EXISTS (
            SELECT 1 FROM organization_memberships personal_owner
            WHERE personal_owner.account_id = p_account_id
              AND personal_owner.personal_workspace_id = access.workspace_id
          )
      ),
      'revokedAt', membership.revoked_at,
      'createdAt', membership.created_at,
      'updatedAt', membership.updated_at
    ) ORDER BY lower(coalesce(auth_user.name, auth_user.email, membership.subject_id)), membership.id
  ), '[]'::jsonb) INTO result
  FROM organization_memberships membership
  LEFT JOIN auth_users auth_user
    ON membership.subject_id = 'user:' || auth_user.id
  WHERE membership.account_id = p_account_id;
  RETURN result;
END
$body$;
$definition$, '{{schema}}', data_schema);
END
$organization_directory_pages$;

COMMENT ON FUNCTION get_organization_administration_overview(p_account_id uuid, p_actor_subject_id text) IS 'Organization-admin projection of canonical organization identity and one bounded page of shared workspaces with bounded access rosters; page requested through opengeni.organization_administration_page (1699). Personal workspaces are excluded in the database.';
COMMENT ON FUNCTION list_organization_administration_members(p_account_id uuid, p_actor_subject_id text) IS 'Safe organization-admin member projection with a bounded shared-workspace access preview and its total count, and no personal-workspace metadata (1699).';
