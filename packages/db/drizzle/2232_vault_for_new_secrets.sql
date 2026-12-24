-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: vaults holds a handful of rows per person, and the column added in this transaction is false in all of them
-- online-safety-exception: nonconcurrent-index: vaults holds a handful of rows per person, and the partial index starts out empty
-- A person can choose one of their own connected vaults (Bitwarden, 1Password
-- and similar) for the secrets their agents save (docs/secrets.md, "Where new
-- secrets go"). Without a choice nothing changes.
--
-- * vaults.takes_new_secrets marks the chosen vault: at most one per person,
--   only an Only-me vault that is connected. Unlinking the vault removes the
--   row and so the choice.
-- * update_vault takes "takesNewSecrets", clearing the person's earlier choice.
-- * ensure_default_vault("user") also answers "newSecretsVault": the chosen
--   vault, whether this workspace may use it, and whether this caller can.
-- * vault_summary_json also answers "takesNewSecrets".
--
-- The routines are otherwise 0977's, with the same signatures, owners and
-- grants; search paths are pinned again below.
--
-- Rolling: the previous release ignores the new keys and keeps saving in
-- Private, and never sends "takesNewSecrets".
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE vaults ADD COLUMN takes_new_secrets boolean NOT NULL DEFAULT false;
ALTER TABLE vaults ADD CONSTRAINT vaults_takes_new_secrets_check
  CHECK (NOT takes_new_secrets OR (owner_kind = 'user' AND source <> 'opengeni'));
CREATE UNIQUE INDEX vaults_takes_new_secrets_idx
  ON vaults (account_id, owner_organization_membership_id) WHERE takes_new_secrets;
COMMENT ON COLUMN vaults.takes_new_secrets IS 'The connected Only-me vault this person chose for the secrets their agents save.';

CREATE OR REPLACE FUNCTION opengeni_private.vault_summary_json(p_vault vaults, p_context jsonb) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path FROM CURRENT
    AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_vault.id,
    'workspaceId', p_vault.workspace_id,
    'ownerKind', p_vault.owner_kind,
    'ownerLabel', CASE p_vault.owner_kind
      WHEN 'user' THEN 'Only me'
      WHEN 'task' THEN 'This task'
      WHEN 'workspace' THEN (SELECT workspace.name FROM workspaces workspace WHERE workspace.id = p_vault.workspace_id)
      ELSE (SELECT account.name FROM managed_accounts account WHERE account.id = p_vault.account_id)
    END,
    'rootSessionId', p_vault.root_session_id,
    'name', p_vault.name,
    'description', p_vault.description,
    'source', p_vault.source,
    'mode', p_vault.mode,
    'syncStatus', p_vault.sync_status,
    'syncErrorCode', p_vault.sync_error_code,
    'syncErrorMessage', p_vault.sync_error_message,
    'lastSyncedAt', p_vault.last_synced_at,
    'rateLimitedUntil', p_vault.rate_limited_until,
    'providerConnectionId', p_vault.provider_connection_id,
    'providerVaultRef', p_vault.provider_vault_ref,
    'providerOperations', p_vault.provider_operations,
    'providerFreshness', p_vault.provider_freshness,
    'providerCacheEpoch', p_vault.provider_cache_epoch::text,
    'availability', CASE WHEN p_vault.owner_kind IN ('organization', 'user') THEN pg_catalog.jsonb_build_object(
      'allowedWorkspaceIds', pg_catalog.to_jsonb(p_vault.allowed_workspace_ids),
      'allowPersonalWorkspaces', p_vault.allow_personal_workspaces
    ) END,
    'isDefault', p_vault.is_default,
    'takesNewSecrets', p_vault.takes_new_secrets,
    'itemCount', (SELECT pg_catalog.count(*) FROM vault_items item
      WHERE item.vault_id = p_vault.id AND item.archived_at IS NULL),
    'ownedByCaller', p_vault.owner_kind = 'user'
      AND p_vault.owner_organization_membership_id = (p_context ->> 'membershipId')::uuid,
    'generation', p_vault.generation,
    'createdBySubjectId', p_vault.created_by_subject_id,
    'createdAt', p_vault.created_at,
    'updatedAt', p_vault.updated_at
  )
$$;

CREATE OR REPLACE FUNCTION ensure_default_vault(p_workspace uuid, p_owner_kind text, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  vault_row vaults;
  result jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal, p_workspace);
  vault_row := opengeni_private.vault_ensure_default(context, p_owner_kind);
  result := opengeni_private.vault_summary_json(vault_row, context) || pg_catalog.jsonb_build_object(
    'tier', CASE vault_row.owner_kind WHEN 'user' THEN 1 ELSE 2 END);
  IF p_owner_kind = 'user' THEN
    -- The connected vault this person chose for new secrets, also when this
    -- caller can't use it here: the application then says so.
    result := result || pg_catalog.jsonb_build_object('newSecretsVault', (
      SELECT pg_catalog.jsonb_build_object('id', chosen.id, 'name', chosen.name,
        'availableHere', chosen.allowed_workspace_ids IS NULL OR chosen.workspace_id = p_workspace
          OR p_workspace = ANY (chosen.allowed_workspace_ids),
        'reachable', chosen.id IN (
          SELECT reach.vault_id FROM opengeni_private.vault_reach(context) reach))
      FROM vaults chosen
      WHERE chosen.takes_new_secrets AND chosen.owner_kind = 'user'
        AND chosen.account_id = vault_row.account_id
        AND chosen.owner_organization_membership_id = vault_row.owner_organization_membership_id));
  END IF;
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

CREATE OR REPLACE FUNCTION update_vault(p_id uuid, p_expected_generation bigint, p jsonb, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  vault_row vaults;
  new_name text;
  allowed uuid[];
  result jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  vault_row := opengeni_private.vault_reachable_row(context, p_id);
  IF vault_row.owner_kind = 'task' THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'task vaults cannot be changed');
  END IF;
  IF vault_row.owner_kind = 'organization' AND NOT coalesce((p ->> 'allowOrganization')::boolean, false) THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'organization vaults need account:admin');
  END IF;
  IF p_expected_generation IS DISTINCT FROM vault_row.generation THEN
    PERFORM opengeni_private.vault_raise('vault_generation_conflict', 'vault changed since it was read',
      pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'generation', vault_row.generation));
  END IF;
  new_name := coalesce(p ->> 'name', vault_row.name);
  IF new_name IS DISTINCT FROM vault_row.name THEN
    PERFORM opengeni_private.vault_assert_name(new_name, 'Vault');
  END IF;
  IF vault_name_key(new_name) <> vault_row.name_key THEN
    IF EXISTS (
      SELECT 1 FROM vaults vault
      WHERE vault.account_id = vault_row.account_id AND vault.owner_kind = vault_row.owner_kind
        AND vault.id <> vault_row.id AND vault.name_key = vault_name_key(new_name)
        AND (vault_row.owner_kind = 'organization'
          OR (vault_row.owner_kind = 'workspace' AND vault.workspace_id = vault_row.workspace_id)
          OR (vault_row.owner_kind = 'user'
            AND vault.owner_organization_membership_id = vault_row.owner_organization_membership_id))
    ) THEN
      PERFORM opengeni_private.vault_raise('vault_name_conflict', 'a vault with this name already exists',
        pg_catalog.jsonb_build_object('name', new_name));
    END IF;
    INSERT INTO vault_name_aliases (account_id, scope_key, name_key, vault_id)
    VALUES (vault_row.account_id, opengeni_private.vault_owner_scope_key(vault_row), vault_row.name_key, vault_row.id)
    ON CONFLICT (account_id, scope_key, name_key) DO UPDATE
      SET vault_id = EXCLUDED.vault_id, created_at = pg_catalog.now();
    DELETE FROM vault_name_aliases alias
    WHERE alias.vault_id = vault_row.id AND alias.name_key = vault_name_key(new_name);
  END IF;
  IF p ? 'description' AND p ->> 'description' IS NOT NULL
    AND pg_catalog.char_length(p ->> 'description') > 2000 THEN
    PERFORM opengeni_private.vault_raise('invalid_secret_name', 'vault descriptions are at most 2000 characters');
  END IF;
  IF vault_row.owner_kind = 'user' AND vault_row.is_default AND p ? 'availability'
    AND pg_catalog.jsonb_typeof(p #> '{availability,allowedWorkspaceIds}') = 'array' THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied',
      'the default Only-me vault is available in every workspace',
      pg_catalog.jsonb_build_object('vaultId', vault_row.id));
  END IF;
  IF vault_row.owner_kind IN ('organization', 'user') AND p ? 'availability' THEN
    IF pg_catalog.jsonb_typeof(p #> '{availability,allowedWorkspaceIds}') = 'array' THEN
      allowed := ARRAY(SELECT pg_catalog.jsonb_array_elements_text(p #> '{availability,allowedWorkspaceIds}')::uuid);
    END IF;
  END IF;
  IF p ? 'takesNewSecrets' THEN
    IF vault_row.owner_kind <> 'user' OR vault_row.source = 'opengeni' THEN
      PERFORM opengeni_private.vault_raise('vault_permission_denied',
        'only your own connected vaults can be chosen for new secrets',
        pg_catalog.jsonb_build_object('vaultId', vault_row.id));
    END IF;
    IF (p ->> 'takesNewSecrets')::boolean THEN
      IF vault_row.mode <> 'read_write' THEN
        PERFORM opengeni_private.vault_raise('vault_read_only',
          'a read-only vault cannot take new secrets',
          pg_catalog.jsonb_build_object('vaultId', vault_row.id));
      END IF;
      -- One choice per person: two choices at once take turns.
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
        'vault-new-secrets:' || vault_row.account_id::text || ':'
          || vault_row.owner_organization_membership_id::text, 0));
      UPDATE vaults SET takes_new_secrets = false, updated_at = pg_catalog.now()
      WHERE takes_new_secrets AND owner_kind = 'user' AND id <> vault_row.id
        AND account_id = vault_row.account_id
        AND owner_organization_membership_id = vault_row.owner_organization_membership_id;
    END IF;
  END IF;
  UPDATE vaults SET
    name = new_name,
    takes_new_secrets = coalesce((p ->> 'takesNewSecrets')::boolean, takes_new_secrets),
    description = CASE WHEN p ? 'description' THEN p ->> 'description' ELSE description END,
    allowed_workspace_ids = CASE
      WHEN owner_kind = 'organization' AND p ? 'availability' THEN allowed
      WHEN owner_kind = 'user' AND p ? 'availability'
        THEN opengeni_private.vault_workspace_set(allowed)
      ELSE allowed_workspace_ids END,
    allow_personal_workspaces = CASE WHEN owner_kind = 'organization' AND p ? 'availability'
      THEN coalesce((p #>> '{availability,allowPersonalWorkspaces}')::boolean, true)
      ELSE allow_personal_workspaces END,
    generation = generation + 1,
    updated_at = pg_catalog.now()
  WHERE id = vault_row.id
  RETURNING * INTO vault_row;
  PERFORM opengeni_private.vault_audit(vault_row.account_id, (context ->> 'workspaceId')::uuid,
    context ->> 'subjectId', 'vault.updated', 'vault', vault_row.id::text,
    pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'name', vault_row.name,
      'changed', (SELECT coalesce(pg_catalog.jsonb_agg(key), '[]'::jsonb)
        FROM pg_catalog.jsonb_object_keys(p - 'allowOrganization') key)));
  result := opengeni_private.vault_summary_json(vault_row, context) || pg_catalog.jsonb_build_object(
    'tier', CASE vault_row.owner_kind WHEN 'user' THEN 1 WHEN 'workspace' THEN 2 ELSE 3 END);
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

DO $new_secrets_search_paths$
DECLARE
  signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'opengeni_private.vault_summary_json(vaults, jsonb)',
    'ensure_default_vault(uuid, text, jsonb)',
    'update_vault(uuid, bigint, jsonb, jsonb)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, %I, opengeni_private, pg_temp',
      signature, current_schema());
  END LOOP;
END $new_secrets_search_paths$;
