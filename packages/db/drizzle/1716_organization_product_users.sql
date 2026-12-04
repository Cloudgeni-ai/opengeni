-- deployment-mode: rolling
-- Product users are not organization members.
--
-- An embedding product's end users (`external_user:` subjects, created by
-- ensure_external_identity for an organization API key's asUser or external
-- member add) hold an organization membership so their personal workspace,
-- suspension and offboarding work like everyone else's. Seats, the member
-- names list and workspace member candidates already count only people
-- (`user:`). list_organization_administration_members, the owners' and
-- admins' people directory, returned every membership, so a product with many
-- end users filled the Members list with them (and its 1000-row refusal
-- counted them too).
--
-- This replaces that known routine's body, which keeps its grant and its
-- contract for the previous release (docs/migrations-expand-contract.md):
--
--   * By default it returns the organization's members without product users,
--     and the 1000-row refusal counts only those. Every existing caller wants
--     people (the People page, Console roles, model connection people and
--     subscription access filter to `user:` already).
--   * A caller asks for product users through the transaction-local setting
--     opengeni.organization_administration_members, a JSON object with:
--       kind    "product_users" (required)
--       limit   rows per page, 1..100 (default 50)
--       after   the previous page's `next` ({source, key, id})
--       query   case-insensitive substring of the name, email, the product's
--               id or its source
--     and gets {productUsers, next, total}: one page of the organization's
--     product users that are not removed, ordered by source and then name,
--     each with the product's own id and source (external_identities, read
--     under its provisioning marker as 1172 does, else the best-effort
--     organization_end_user_labels of 1377), the display name and email the
--     product sent (organization_end_user_profiles, 1510) and the first 50
--     shared workspaces they can use. `total` counts every product user the
--     query matches. The function reads and clears the setting before any
--     other work, so a request applies to the next call in the same scope;
--     the application sets it and calls in one transaction. Unknown fields or
--     invalid values raise 22023.
--
-- No data changes: the subject kind is fixed when a membership is created, so
-- every existing row is already on the right side.
SET LOCAL lock_timeout = '5s';

DO $organization_product_users$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION list_organization_administration_members(p_account_id uuid, p_actor_subject_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $body$
DECLARE
  actor organization_memberships%ROWTYPE;
  request_text text := nullif(
    pg_catalog.current_setting('opengeni.organization_administration_members', true), ''
  );
  request jsonb;
  page_limit integer := 50;
  after_source text;
  after_key text;
  after_id uuid;
  name_query text;
  matched integer;
  page_rows jsonb;
  page_next jsonb;
  result jsonb;
  previous_marker text := pg_catalog.current_setting('opengeni.organization_tenancy_lifecycle', true);
BEGIN
  -- A product-users request applies to this one call only.
  PERFORM pg_catalog.set_config('opengeni.organization_administration_members', '', true);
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

  IF request_text IS NOT NULL THEN
    BEGIN
      request := request_text::jsonb;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'invalid product users request' USING ERRCODE = '22023';
    END;
    IF pg_catalog.jsonb_typeof(request) <> 'object'
      OR request->>'kind' IS DISTINCT FROM 'product_users'
      OR EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_object_keys(request) field
        WHERE field NOT IN ('kind', 'limit', 'after', 'query')
      )
    THEN
      RAISE EXCEPTION 'invalid product users request' USING ERRCODE = '22023';
    END IF;
    IF request ? 'limit' THEN
      IF pg_catalog.jsonb_typeof(request->'limit') <> 'number'
        OR (request->>'limit')::numeric NOT BETWEEN 1 AND 100
        OR (request->>'limit')::numeric <> pg_catalog.trunc((request->>'limit')::numeric)
      THEN
        RAISE EXCEPTION 'invalid product users request' USING ERRCODE = '22023';
      END IF;
      page_limit := (request->>'limit')::integer;
    END IF;
    IF request->'after' IS NOT NULL AND request->'after' <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(request->'after') <> 'object'
        OR pg_catalog.jsonb_typeof(request->'after'->'source') <> 'string'
        OR pg_catalog.jsonb_typeof(request->'after'->'key') <> 'string'
        OR pg_catalog.jsonb_typeof(request->'after'->'id') <> 'string'
        OR pg_catalog.length(request->'after'->>'source') > 1024
        OR pg_catalog.length(request->'after'->>'key') > 4096
        OR (request->'after'->>'id') !~
          '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN
        RAISE EXCEPTION 'invalid product users request' USING ERRCODE = '22023';
      END IF;
      after_source := request->'after'->>'source';
      after_key := request->'after'->>'key';
      after_id := (request->'after'->>'id')::uuid;
    END IF;
    IF request ? 'query' AND request->'query' <> 'null'::jsonb THEN
      IF pg_catalog.jsonb_typeof(request->'query') <> 'string'
        OR pg_catalog.length(request->>'query') > 200
      THEN
        RAISE EXCEPTION 'invalid product users request' USING ERRCODE = '22023';
      END IF;
      name_query := nullif(pg_catalog.lower(pg_catalog.btrim(request->>'query')), '');
    END IF;

    -- The product's own id and source live in external_identities, which only
    -- its provisioning marker reads (as 1172 does); the marker is put back
    -- below, and a failure rolls it back with the statement.
    PERFORM pg_catalog.set_config(
      'opengeni.organization_tenancy_lifecycle', 'external_identity_provisioning', true
    );
    WITH identified AS (
      SELECT membership.id, membership.subject_id, membership.status,
        membership.authorization_revision, membership.created_at, membership.updated_at,
        coalesce(identity.source, label.source) AS source,
        coalesce(identity.external_id, label.external_id) AS external_id,
        profile.display_name, profile.email
      FROM organization_memberships membership
      LEFT JOIN external_identities identity
        ON identity.account_id = membership.account_id
        AND identity.subject_id = membership.subject_id
      LEFT JOIN organization_end_user_labels label
        ON label.account_id = membership.account_id AND label.subject_id = membership.subject_id
      LEFT JOIN organization_end_user_profiles profile
        ON profile.account_id = membership.account_id
        AND profile.subject_id = membership.subject_id
      WHERE membership.account_id = p_account_id
        AND membership.subject_id LIKE 'external_user:%'
        AND membership.status <> 'revoked'
    ), product_user AS (
      SELECT identified.*,
        coalesce(identified.source, '') AS source_key,
        pg_catalog.lower(coalesce(
          identified.display_name, identified.email, identified.external_id,
          identified.subject_id
        )) AS sort_key
      FROM identified
    ), matching AS (
      SELECT * FROM product_user
      WHERE name_query IS NULL
        OR pg_catalog.strpos(pg_catalog.lower(coalesce(display_name, '')), name_query) > 0
        OR pg_catalog.strpos(pg_catalog.lower(coalesce(email, '')), name_query) > 0
        OR pg_catalog.strpos(pg_catalog.lower(coalesce(external_id, '')), name_query) > 0
        OR pg_catalog.strpos(pg_catalog.lower(coalesce(source, '')), name_query) > 0
    ), page AS (
      SELECT matching.*, pg_catalog.row_number() OVER (
        ORDER BY matching.source_key, matching.sort_key, matching.id
      ) AS position
      FROM matching
      WHERE after_id IS NULL
        OR (matching.source_key, matching.sort_key, matching.id)
          > (after_source, after_key, after_id)
      ORDER BY matching.source_key, matching.sort_key, matching.id
      LIMIT page_limit + 1
    )
    SELECT
      coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', page.id,
        'organizationId', p_account_id,
        'subjectId', page.subject_id,
        'source', page.source,
        'externalId', page.external_id,
        'displayName', page.display_name,
        'email', page.email,
        'status', page.status,
        'authorizationRevision', page.authorization_revision,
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
              AND access.subject_id = page.subject_id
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
            AND access.subject_id = page.subject_id
            AND NOT EXISTS (
              SELECT 1 FROM organization_memberships personal_owner
              WHERE personal_owner.account_id = p_account_id
                AND personal_owner.personal_workspace_id = access.workspace_id
            )
        ),
        'createdAt', page.created_at,
        'updatedAt', page.updated_at
      ) ORDER BY page.position) FILTER (WHERE page.position <= page_limit), '[]'::jsonb),
      CASE WHEN pg_catalog.count(*) > page_limit THEN (
        SELECT pg_catalog.jsonb_build_object(
          'source', last_row.source_key, 'key', last_row.sort_key, 'id', last_row.id
        )
        FROM page last_row WHERE last_row.position = page_limit
      ) END,
      (SELECT pg_catalog.count(*)::integer FROM matching)
    INTO page_rows, page_next, matched
    FROM page;
    PERFORM pg_catalog.set_config(
      'opengeni.organization_tenancy_lifecycle', coalesce(previous_marker, ''), true
    );
    RETURN pg_catalog.jsonb_build_object(
      'productUsers', page_rows,
      'next', page_next,
      'total', matched
    );
  END IF;

  IF (
    SELECT count(*) FROM organization_memberships
    WHERE account_id = p_account_id AND subject_id NOT LIKE 'external_user:%'
  ) > 1000 THEN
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
  WHERE membership.account_id = p_account_id
    AND membership.subject_id NOT LIKE 'external_user:%';
  -- The lifecycle marker set above is this call's alone.
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_marker, ''), true
  );
  RETURN result;
END
$body$;
$definition$, '{{schema}}', data_schema);
END
$organization_product_users$;

COMMENT ON FUNCTION list_organization_administration_members(p_account_id uuid, p_actor_subject_id text) IS 'Safe organization-admin member projection without product users (external_user:), with a bounded shared-workspace access preview and its total count, and no personal-workspace metadata; a page of product users when requested through opengeni.organization_administration_members (1716).';
