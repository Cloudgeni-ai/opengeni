-- deployment-mode: rolling
-- The same item can be in several connected vaults (a Bitwarden item in two
-- collections). A write through one of them advanced only that vault's cache
-- epoch, so another process could use the old value through the other vault
-- until its answer expired. set_vault_sync_status now also takes
-- "connectionChanged": it advances the epoch of every vault on the same
-- connection, also those the caller can't see, and changes nothing else. The
-- caller must reach the vault it names, as before.
--
-- The routine is otherwise 0977's, with the same signature, owner and grants;
-- its search path is pinned again below.
--
-- Rolling: the previous release never sends the new key.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE OR REPLACE FUNCTION set_vault_sync_status(p_vault uuid, p jsonb, p_principal jsonb DEFAULT NULL::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  vault_row vaults;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  vault_row := opengeni_private.vault_reachable_row(context, p_vault);
  IF vault_row.source = 'opengeni' THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'only connected vaults sync');
  END IF;
  IF p ->> 'connectionChanged' = 'true' THEN
    -- In one order, so that two writes at once take turns.
    PERFORM 1 FROM vaults linked
    WHERE linked.id = vault_row.id OR linked.provider_connection_id = vault_row.provider_connection_id
    ORDER BY linked.id FOR NO KEY UPDATE OF linked;
    UPDATE vaults linked SET provider_cache_epoch = linked.provider_cache_epoch + 1
    WHERE linked.id = vault_row.id OR linked.provider_connection_id = vault_row.provider_connection_id;
    PERFORM opengeni_private.vault_capability_close();
    RETURN;
  END IF;
  SELECT locked.* INTO vault_row FROM vaults locked
  WHERE locked.id = vault_row.id FOR NO KEY UPDATE OF locked;
  IF vault_row.id IS NULL THEN
    PERFORM opengeni_private.vault_raise('vault_not_found', 'vault not found');
  END IF;
  IF p ? 'expectedCacheEpoch'
    AND (p ->> 'expectedCacheEpoch')::bigint IS DISTINCT FROM vault_row.provider_cache_epoch THEN
    PERFORM opengeni_private.vault_raise('provider_conflict',
      'another refresh settled first; this late inventory was not applied',
      pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'superseded', true));
  END IF;
  IF p ? 'operations' AND (
    pg_catalog.jsonb_typeof(p -> 'operations') NOT IN ('object', 'null')
    OR pg_catalog.octet_length((p -> 'operations')::text) > 4096) THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied',
      'provider operations must be a small JSON object');
  END IF;
  IF p ? 'freshness' AND (
    pg_catalog.jsonb_typeof(p -> 'freshness') NOT IN ('object', 'null')
    OR pg_catalog.octet_length((p -> 'freshness')::text) > 1024) THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied',
      'provider freshness must be a small JSON object');
  END IF;
  IF p ? 'mirror' THEN
    IF NOT (p ? 'expectedCacheEpoch') THEN
      PERFORM opengeni_private.vault_raise('provider_conflict',
        'atomic refresh settlement requires its pre-I/O cache epoch');
    END IF;
    IF p ->> 'status' IS DISTINCT FROM 'ok' OR pg_catalog.jsonb_typeof(p -> 'mirror') <> 'object' THEN
      PERFORM opengeni_private.vault_raise('provider_inventory_incomplete',
        'only a successful refresh may replace the inventory');
    END IF;
    PERFORM upsert_provider_vault_items(p_vault, p #>> '{mirror,contentVersion}',
      p #> '{mirror,items}', p_principal);
    PERFORM opengeni_private.vault_capability_open('write');
  END IF;
  UPDATE vaults SET
    provider_cache_epoch = provider_cache_epoch + CASE WHEN p ? 'mirror' THEN 0 ELSE 1 END,
    sync_status = p ->> 'status',
    sync_error_code = p ->> 'errorCode',
    sync_error_message = pg_catalog.left(p ->> 'errorMessage', 2000),
    rate_limited_until = nullif(p ->> 'rateLimitedUntil', '')::timestamptz,
    last_synced_at = CASE WHEN p ->> 'status' = 'ok' THEN pg_catalog.now() ELSE last_synced_at END,
    provider_operations = CASE WHEN p ? 'operations'
      THEN nullif(p -> 'operations', 'null'::jsonb) ELSE provider_operations END,
    provider_freshness = CASE WHEN p ? 'freshness'
      THEN nullif(p -> 'freshness', 'null'::jsonb) ELSE provider_freshness END,
    updated_at = pg_catalog.now()
  WHERE id = vault_row.id;
  IF p ->> 'status' IN ('error', 'auth_expired') THEN
    PERFORM opengeni_private.vault_audit(vault_row.account_id, (context ->> 'workspaceId')::uuid,
      context ->> 'subjectId', 'vault.provider.error', 'vault', vault_row.id::text,
      pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'status', p ->> 'status',
        'errorCode', p ->> 'errorCode'));
  END IF;
  PERFORM opengeni_private.vault_capability_close();
END
$$;

DO $sync_status_search_path$
BEGIN
  EXECUTE format('ALTER FUNCTION set_vault_sync_status(uuid, jsonb, jsonb) '
    'SET search_path = pg_catalog, %I, opengeni_private, pg_temp', current_schema());
END $sync_status_search_path$;
