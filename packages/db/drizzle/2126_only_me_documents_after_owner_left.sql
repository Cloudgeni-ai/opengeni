-- deployment-mode: rolling
-- An agent keeps working after the person it works for was suspended, removed
-- from the workspace or revoked from the organization. It must no longer open
-- that person's Only me documents, spreadsheets and presentations.
--
-- `opengeni_private.private_subject` is the one rule for whose private things
-- a turn may read: the person, or null once they provably left. The runtime
-- composed it as SQL (`privateSubjectSql`) and now calls this function, so the
-- document check below and every other reader share it. "Left" means their
-- organization has a record of them that gives no access here. Someone it has
-- no record of has not provably left; a service or key is not a person who can.
--
-- It names a subject, so it is not an authorization. It lends no rights either
-- (SECURITY INVOKER): the caller needs what the rule reads.
--
-- Functions only: no table is locked, rewritten or scanned. The previous
-- release never calls the new function, and gets the same columns and the same
-- refusal from the replaced one.
CREATE OR REPLACE FUNCTION opengeni_private.private_subject(p_account_id uuid, p_workspace_id uuid, p_subject_id text) RETURNS text
    LANGUAGE plpgsql
    SECURITY INVOKER
    AS $$
DECLARE
  prior_subject text := coalesce(current_setting('opengeni.subject_id', true), '');
  prior_marker text := coalesce(
    current_setting('opengeni.organization_tenancy_lifecycle', true), ''
  );
  memberships jsonb;
  usable boolean;
BEGIN
  IF p_subject_id IS NULL
    OR (p_subject_id NOT LIKE 'user:%' AND p_subject_id NOT LIKE 'external_user:%')
  THEN
    RETURN p_subject_id;
  END IF;

  -- The membership list answers only for the transaction's own subject, and
  -- leaves a marker behind. Both are put back; an error rolls them back.
  PERFORM set_config('opengeni.subject_id', p_subject_id, true);
  -- An external_user: exists only through a provisioned identity and
  -- membership; one that is no longer active may not list them.
  IF p_subject_id LIKE 'user:%'
    OR opengeni_private.active_external_owning_subject(p_account_id, p_subject_id)
  THEN
    memberships := list_self_organization_memberships(p_subject_id);
  END IF;
  PERFORM set_config('opengeni.subject_id', prior_subject, true);
  PERFORM set_config('opengeni.organization_tenancy_lifecycle', prior_marker, true);

  IF memberships IS NULL THEN RETURN NULL; END IF;
  SELECT count(*) = 0 OR bool_or(
    membership->>'status' = 'active' AND (
      membership->>'personalWorkspaceId' = p_workspace_id::text
      OR EXISTS (
        SELECT 1 FROM workspace_memberships
        WHERE workspace_memberships.subject_id = p_subject_id
          AND workspace_memberships.workspace_id = p_workspace_id
          -- A Personal workspace's own row is not evidence of access.
          AND NOT EXISTS (
            SELECT 1 FROM workspaces personal_workspace
            WHERE personal_workspace.id = workspace_memberships.workspace_id
              AND personal_workspace.external_source = 'opengeni:organization-membership'
          )
      )
    )
  ) INTO usable
  FROM jsonb_array_elements(memberships) membership
  WHERE membership->>'organizationId' = p_account_id::text;
  RETURN CASE WHEN usable THEN p_subject_id END;
END
$$;
-- The document check calls it as the database owner, so the caller's temporary
-- schema comes last: a temporary table must not stand in for a membership.
DO $path$
BEGIN
  EXECUTE pg_catalog.format(
    'ALTER FUNCTION opengeni_private.private_subject(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END $path$;
REVOKE ALL ON FUNCTION opengeni_private.private_subject(uuid, uuid, text) FROM PUBLIC;
DO $grant$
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
      'GRANT EXECUTE ON FUNCTION opengeni_private.private_subject(uuid, uuid, text) TO %I',
      application_role
    );
  END LOOP;
END $grant$;

CREATE OR REPLACE FUNCTION opengeni_private.authorize_editable_artifact_actor(p_account_id uuid, p_workspace_id uuid, p_artifact_id text, p_actor_kind text, p_actor_subject_id text, p_agent_session_id text, p_agent_turn_id text, p_agent_attempt_id text, p_agent_generation integer, p_service_name text, p_permission text, p_data_schema name DEFAULT "current_schema"()) RETURNS TABLE(allowed boolean, authorization_revision bigint)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE data_schema name;
DECLARE required_permission text;
DECLARE current_revision bigint;
DECLARE principal_allowed boolean := false;
DECLARE artifact_visibility text;
DECLARE artifact_owner text;
BEGIN
  IF p_account_id IS NULL OR p_workspace_id IS NULL
    OR p_artifact_id IS NULL
    OR p_artifact_id !~ '^[0-9a-f]{32}$' OR p_artifact_id ~ '^0+$'
    OR p_actor_kind IS NULL OR p_actor_kind NOT IN ('human', 'agent', 'service')
    OR p_actor_subject_id IS NULL
    OR octet_length(p_actor_subject_id) NOT BETWEEN 1 AND 1024
    OR p_actor_subject_id <> btrim(p_actor_subject_id)
    OR p_permission IS NULL
    OR p_permission NOT IN ('create', 'read', 'edit', 'import', 'export', 'manage')
    OR NOT opengeni_private.editable_artifact_scope_matches_context(
      p_account_id, p_workspace_id
    )
  THEN
    RAISE EXCEPTION 'editable artifact authorization request is invalid'
      USING ERRCODE = '22023';
  END IF;
  IF (p_actor_kind = 'human' AND (
      p_agent_session_id IS NOT NULL OR p_agent_turn_id IS NOT NULL
      OR p_agent_attempt_id IS NOT NULL OR p_agent_generation IS NOT NULL
      OR p_service_name IS NOT NULL
    )) OR (p_actor_kind = 'agent' AND (
      p_agent_session_id IS NULL OR p_agent_turn_id IS NULL
      OR p_agent_attempt_id IS NULL OR p_agent_generation IS NULL
      OR p_agent_generation < 0 OR p_service_name IS NOT NULL
    )) OR (p_actor_kind = 'service' AND (
      p_agent_session_id IS NOT NULL OR p_agent_turn_id IS NOT NULL
      OR p_agent_attempt_id IS NOT NULL OR p_agent_generation IS NOT NULL
      OR p_service_name IS NULL
    ))
  THEN
    RAISE EXCEPTION 'editable artifact authorization actor is invalid'
      USING ERRCODE = '22023';
  END IF;

  data_schema := opengeni_private.resolve_editable_artifact_data_schema(p_data_schema);
  required_permission := CASE
    WHEN p_permission IN ('read', 'export') THEN 'artifacts:read'
    ELSE 'artifacts:publish'
  END;

  IF p_permission IN ('create', 'import') THEN
    current_revision := opengeni_private.ensure_editable_artifact_scope_authorization_head(
      p_account_id, p_workspace_id, data_schema
    );
  ELSE
    EXECUTE pg_catalog.format($query$
      SELECT artifact.authorization_revision, artifact.visibility, artifact.owner_subject_id
      FROM %I.editable_artifacts artifact
      WHERE artifact.account_id = $1 AND artifact.workspace_id = $2
        AND artifact.id = $3
    $query$, data_schema)
      INTO current_revision, artifact_visibility, artifact_owner
      USING p_account_id, p_workspace_id, p_artifact_id;
    current_revision := coalesce(current_revision, 1);
  END IF;

  IF p_actor_kind = 'agent' THEN
    EXECUTE pg_catalog.format($query$
      SELECT true
      FROM %I.sessions session
      JOIN %I.session_turns turn
        ON turn.account_id = session.account_id
        AND turn.workspace_id = session.workspace_id
        AND turn.session_id = session.id
      JOIN %I.session_turn_attempts attempt
        ON attempt.account_id = turn.account_id
        AND attempt.workspace_id = turn.workspace_id
        AND attempt.session_id = turn.session_id
        AND attempt.turn_id = turn.id
      WHERE session.account_id = $1 AND session.workspace_id = $2
        AND session.id::text = $3
        AND turn.id::text = $4
        AND attempt.id::text = $5
        AND session.active_turn_id = turn.id
        AND turn.active_attempt_id = attempt.id
        AND turn.execution_generation = $6
        AND attempt.execution_generation = $6
        AND turn.status IN ('running', 'requires_action', 'recovering', 'waiting_capacity')
        AND attempt.state IN ('claimed', 'running')
        AND attempt.closed_at IS NULL AND attempt.quiesced_at IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM %I.session_attempt_interruptions interruption
          WHERE interruption.account_id = session.account_id
            AND interruption.workspace_id = session.workspace_id
            AND interruption.session_id = session.id
            AND interruption.attempt_id = attempt.id
            AND interruption.state IN ('pending', 'delivered', 'acknowledged')
        )
        AND (
          session.first_party_mcp_permissions IS NULL
          OR session.first_party_mcp_permissions ? $7
          OR session.first_party_mcp_permissions ? 'workspace:admin'
        )
      LIMIT 1
      FOR SHARE OF session, turn, attempt
    $query$, data_schema, data_schema, data_schema, data_schema)
      INTO principal_allowed
      USING p_account_id, p_workspace_id, p_agent_session_id,
        p_agent_turn_id, p_agent_attempt_id, p_agent_generation,
        required_permission;
  ELSIF p_actor_kind = 'service'
    AND p_service_name = 'api_key'
    AND p_actor_subject_id ~ '^api_key:[0-9a-fA-F-]{36}$'
  THEN
    EXECUTE pg_catalog.format($query$
      SELECT true
      FROM %I.api_keys api_key
      WHERE api_key.account_id = $1 AND api_key.workspace_id = $2
        AND api_key.id::text = substring($3 from 9)
        AND api_key.revoked_at IS NULL
        AND (api_key.expires_at IS NULL OR api_key.expires_at > pg_catalog.clock_timestamp())
        AND (api_key.permissions ? $4 OR api_key.permissions ? 'workspace:admin')
      LIMIT 1
      FOR SHARE OF api_key
    $query$, data_schema)
      INTO principal_allowed
      USING p_account_id, p_workspace_id, p_actor_subject_id, required_permission;
  ELSIF p_actor_kind = 'human'
    OR (p_actor_kind = 'service' AND p_service_name = 'configured_key')
  THEN
    EXECUTE pg_catalog.format($query$
      SELECT true
      FROM %I.workspace_memberships membership
      WHERE membership.account_id = $1 AND membership.workspace_id = $2
        AND membership.subject_id = $3
        AND (membership.permissions ? $4 OR membership.permissions ? 'workspace:admin')
      LIMIT 1
      FOR SHARE OF membership
    $query$, data_schema)
      INTO principal_allowed
      USING p_account_id, p_workspace_id, p_actor_subject_id, required_permission;
    -- A person's own personal workspace has no membership row (0869).
    IF NOT coalesce(principal_allowed, false) AND p_actor_kind = 'human'
      AND p_actor_subject_id ~ '^(user|external_user):'
    THEN
      DECLARE prior_lifecycle text := pg_catalog.current_setting(
        'opengeni.organization_tenancy_lifecycle', true
      );
      BEGIN
        PERFORM pg_catalog.set_config(
          'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
        );
        EXECUTE pg_catalog.format($personal$
          SELECT true
          FROM %I.organization_memberships owner_membership
          WHERE owner_membership.account_id = $1
            AND owner_membership.subject_id = $3
            AND owner_membership.personal_workspace_id = $2
            AND owner_membership.status = 'active'
            AND owner_membership.revoked_at IS NULL
          LIMIT 1
          FOR SHARE OF owner_membership
        $personal$, data_schema)
          INTO principal_allowed
          USING p_account_id, p_workspace_id, p_actor_subject_id;
        PERFORM pg_catalog.set_config(
          'opengeni.organization_tenancy_lifecycle', coalesce(prior_lifecycle, ''), true
        );
      END;
    END IF;
  ELSE
    principal_allowed := false;
  END IF;

  -- An Only me artifact opens only for its owner, exactly like an Only me
  -- chat: the owner themselves, or an agent turn acting for them (the turn's
  -- person, as frozen when the turn was accepted) or running in their own Only
  -- me chat. Workspace access alone, administrators, keys and services do not
  -- open it.
  IF coalesce(principal_allowed, false) AND artifact_visibility = 'user_private' THEN
    IF p_actor_kind = 'human' THEN
      principal_allowed := p_actor_subject_id = artifact_owner;
    ELSIF p_actor_kind = 'agent' THEN
      principal_allowed := false;
      EXECUTE pg_catalog.format($query$
        SELECT true
        FROM %I.sessions session
        JOIN %I.session_turns turn
          ON turn.account_id = session.account_id
          AND turn.workspace_id = session.workspace_id
          AND turn.session_id = session.id
        WHERE session.account_id = $1 AND session.workspace_id = $2
          AND session.id::text = $3
          AND turn.id::text = $4
          AND (
            coalesce(
              turn.initiating_human_subject_id,
              CASE WHEN turn.initiator_kind = 'subject' THEN turn.initiator_subject_id END
            ) = $5
            OR (session.visibility = 'user_private' AND session.owner_subject_id = $5)
          )
        LIMIT 1
      $query$, data_schema, data_schema)
        INTO principal_allowed
        USING p_account_id, p_workspace_id, p_agent_session_id, p_agent_turn_id,
          artifact_owner;
      -- Their agent opens it only while they have access to the workspace.
      principal_allowed := coalesce(principal_allowed, false)
        AND opengeni_private.private_subject(
          p_account_id, p_workspace_id, artifact_owner
        ) IS NOT NULL;
    ELSE
      principal_allowed := false;
    END IF;
  END IF;

  RETURN QUERY SELECT coalesce(principal_allowed, false), current_revision;
END;
$_$;
