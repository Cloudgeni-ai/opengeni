-- deployment-mode: rolling
-- load_vault_passkeys_v1: everything a browser's passkey load needs from the
-- database, in one call, and nothing but a fingerprint when it is unchanged.
--
-- Before each browser action the API takes over the person's passkeys and
-- loads them into the browser. Nearly every load found exactly what the
-- browser already held. This call still works out which items the attempt may
-- use at every action, but returns the items only when their fingerprint is
-- not the one the caller names, or when connected logins (whose passkeys are read
-- live from a password manager) were read too long ago.
--
-- * The fingerprint and the rows it stands for come from one statement, so
--   they always belong together.
-- * It hashes whole rows, so a column added later is covered by itself. The
--   columns left out are listed below; none of them changes what is loaded.
-- * It holds only a hash of ids, versions, counts and settings. Stored values
--   (encrypted ones included) are never part of it.
-- * Leases are written only when another browser holds them or they have run
--   half their time, instead of at every action.
--
-- Rolling: nothing the previous release calls changes. The new definer is
-- withheld from the runtime for one release (DEFERRED_RUNTIME_PRIVATE_ROUTINES),
-- because the previous release refuses a runtime grant on a definer it does not
-- know. Until a later migration grants it, every action loads as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE FUNCTION opengeni_private.load_vault_passkeys_v1(
  p_principal jsonb,
  p_holder text,
  p_ttl_seconds integer,
  p_known_fingerprint text,
  p_known_read_at_ms bigint,
  p_connected_max_age_ms integer
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  ttl interval;
  read_at_ms bigint;
  connected_is_fresh boolean;
  result jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  IF nullif(pg_catalog.btrim(p_holder), '') IS NULL OR coalesce(p_ttl_seconds, 0) <= 0 THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'a holder and a positive TTL are required');
  END IF;
  ttl := pg_catalog.make_interval(secs => least(p_ttl_seconds, 86400));
  -- Taken before the rows are read, so they are never older than it says.
  read_at_ms := pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.clock_timestamp()) * 1000);
  connected_is_fresh := coalesce(
    read_at_ms - p_known_read_at_ms BETWEEN 0 AND p_connected_max_age_ms - 1, false);

  WITH allowed AS MATERIALIZED (
    SELECT item, item.id AS item_id, item.vault_id
    FROM vault_items item
    WHERE (item.type = 'passkey' OR item.provider_passkeys IS NOT NULL)
      AND item.archived_at IS NULL
      AND item.account_id = (context ->> 'accountId')::uuid
      AND item.vault_id IN (SELECT reach.vault_id FROM opengeni_private.vault_reach(context) reach)
  ), holding AS MATERIALIZED (
    SELECT vault FROM vaults vault WHERE vault.id IN (SELECT allowed.vault_id FROM allowed)
  ), settings AS MATERIALIZED (
    SELECT coalesce((
      SELECT CASE
        -- Frozen before secrets became a capability: on only when everything
        -- was, as withStoredLaterCapabilities (contracts) reads it.
        WHEN pg_catalog.jsonb_typeof(session_value.agent_config -> 'capabilities') = 'object'
          AND NOT (session_value.agent_config -> 'capabilities') ? 'secrets'
        THEN (session_value.agent_config ->> 'from' IS NOT DISTINCT FROM 'all')::text
        ELSE session_value.agent_config #>> '{capabilities,secrets}' END
      FROM sessions session_value
      WHERE session_value.id = (context ->> 'sessionId')::uuid
        AND session_value.workspace_id = (context ->> 'workspaceId')::uuid
    ), 'true') <> 'false' AS secrets_enabled
  ), state AS MATERIALIZED (
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object(
      'principal', p_principal,
      'context', context,
      'secretsEnabled', (SELECT settings.secrets_enabled FROM settings),
      -- Left out: when it was last used, and the encrypted username hint that
      -- only lists show.
      'items', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(allowed.item)
          - ARRAY['last_used_at', 'username_hint_encrypted'] ORDER BY allowed.item_id)
        FROM allowed),
      'fields', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(field) ORDER BY field.id)
        FROM vault_item_fields field WHERE field.item_id IN (SELECT allowed.item_id FROM allowed)),
      'approvalRules', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(rule) ORDER BY rule.item_id, rule.field_key)
        FROM secret_approval_rules rule
        WHERE rule.account_id = (context ->> 'accountId')::uuid
          AND rule.item_id IN (SELECT allowed.item_id FROM allowed)),
      -- Left out: how the last sync went. A sync that brought anything also
      -- advances provider_cache_epoch.
      'vaults', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(holding.vault)
          - ARRAY['sync_status', 'sync_error_code', 'sync_error_message', 'last_synced_at',
            'rate_limited_until', 'provider_freshness', 'updated_at']
          ORDER BY (holding.vault).id)
        FROM holding),
      -- Left out: the credential itself (its version is in), and use, refresh
      -- and billing bookkeeping.
      'connections', (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(connection)
          - ARRAY['credential_encrypted', 'oauth_client', 'last_used_at', 'last_refresh_at', 'last_error',
            'updated_at', 'claude_usage_snapshot', 'list_pricing', 'price_basis_model_id',
            'price_basis_azure_deployment']
          ORDER BY connection.id)
        FROM connections connection
        WHERE connection.id IN (SELECT (holding.vault).provider_connection_id FROM holding))
    )::text, 'UTF8')), 'hex') AS fingerprint,
    EXISTS (SELECT 1 FROM holding WHERE (holding.vault).source <> 'opengeni') AS connected
  )
  SELECT pg_catalog.jsonb_build_object(
    'fingerprint', state.fingerprint,
    'readAtMs', read_at_ms,
    'subjectId', context ->> 'subjectId',
    'secretsEnabled', settings.secrets_enabled,
    'itemIds', coalesce((SELECT pg_catalog.jsonb_agg(allowed.item_id ORDER BY allowed.item_id) FROM allowed), '[]'::jsonb),
    -- Null: the caller's set is still right.
    'items', CASE WHEN state.fingerprint IS DISTINCT FROM p_known_fingerprint
      OR (state.connected AND NOT connected_is_fresh) THEN coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'item', opengeni_private.vault_item_json(allowed.item, true),
        'approvalFieldKeys', coalesce((SELECT pg_catalog.jsonb_agg(rule.field_key ORDER BY rule.field_key)
          FROM secret_approval_rules rule
          WHERE rule.account_id = (allowed.item).account_id AND rule.item_id = allowed.item_id), '[]'::jsonb),
        'providerItemRef', (allowed.item).provider_item_ref,
        'providerConnectionId', (holding.vault).provider_connection_id,
        'providerVaultRef', (holding.vault).provider_vault_ref,
        'providerCacheEpoch', (holding.vault).provider_cache_epoch::text
      ) ORDER BY allowed.item_id)
      FROM allowed JOIN holding ON (holding.vault).id = allowed.vault_id
    ), '[]'::jsonb) END)
  INTO STRICT result
  FROM state, settings;

  INSERT INTO vault_passkey_leases (item_id, account_id, holder, expires_at)
  SELECT item.id, item.account_id, p_holder, pg_catalog.now() + ttl
  FROM vault_items item
  LEFT JOIN vault_passkey_leases lease ON lease.item_id = item.id
  WHERE item.id IN (SELECT listed.id::uuid FROM pg_catalog.jsonb_array_elements_text(result -> 'itemIds') listed(id))
    AND (lease.holder IS DISTINCT FROM p_holder OR lease.expires_at < pg_catalog.now() + ttl / 2)
  ORDER BY item.id
  ON CONFLICT (item_id) DO UPDATE
    SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at;

  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

COMMENT ON FUNCTION opengeni_private.load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer) IS
  'Leases the passkeys an attempt may use and returns their fingerprint, with the items unless the caller holds them.';

REVOKE ALL ON FUNCTION opengeni_private.load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer) FROM PUBLIC;

-- The search path every vault routine has: catalog first.
DO $load_vault_passkeys_search_path$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer) SET search_path = pg_catalog, %I, opengeni_private, pg_temp',
    current_schema()
  );
END $load_vault_passkeys_search_path$;
