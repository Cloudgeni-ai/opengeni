-- deployment-mode: rolling
-- Chat-created secrets can be erased for good by the chat that created them
-- (docs/secrets.md, "Deleting items").
--
-- An agent asks a person for a password through a secret question, hands the
-- reference to a tool that keeps its own copy, and then has no use for the
-- saved one. secret_delete only archived it, so a person could still restore
-- it. Now the chat that created an item may ask to erase it permanently
-- (secret_delete with erase: true), as long as nothing since moved, copied,
-- edited or used it outside that chat. Everything else keeps today's archive,
-- which protects people's own saved logins from agent mistakes.
--
-- * vault_item_chat_origins: one row for an item a chat created through a
--   secret question (apply_secret_answers) or secret_save (upsert_vault_item
--   with "chatOrigin": "secret_save" from that chat's attempt). The row names
--   the chat, the vault and the item generation it last vouched for. Any
--   write the chat itself did not make removes the row; so does using or
--   reading the item from any other chat, a Site, a service connection, a
--   person's own reference resolution or a person revealing it, copying or
--   moving it (move_vault_item, or an internal read for a copy into a
--   connected vault, by any chat), and storing a reference to it for later
--   (record_vault_secret_use with surface "reference_saved": credential
--   profiles and schedules). Archiving keeps the row but bumps the
--   generation, so the item is no longer erasable; archive_vault_item tells
--   the chat that created an archived item so (createdInThisChat). Every
--   other write bumps the item generation, so a stale row never matches
--   either. No runtime privileges: only these owner routines read or write
--   it.
--
-- * Use versus erase: a use forgets the origin before the value is read, and
--   record_vault_secret_use refuses when a requested item no longer exists,
--   so a concurrent use and erase either delete the item before the value is
--   delivered or turn the erase into an archive.
--
-- * Writes versus erase: before 2060 nothing deleted an item that was not
--   archived, so the routines that write an item by id never re-checked it.
--   Now upsert_vault_item, apply_secret_answers, archive_vault_item and
--   move_vault_item lock the item before writing (copy takes a share lock),
--   so a write that waited for an erase finds the item gone and refuses as
--   not found (or, answering a question by name, creates a new item) instead
--   of writing into a deleted row. restore_vault_item and the person's own
--   delete only act on archived items, which an agent never erases.
--
-- * delete_vault_item_permanently: an agent attempt may now erase an item
--   without archiving it first, only when its own chat's origin row still
--   matches. Otherwise it refuses with reason not_created_in_this_chat, and
--   the server archives the item as before. People's behaviour is unchanged:
--   they still archive before deleting.
--
-- Existing items have no origin row, so they stay archive-only; nothing is
-- backfilled. Connected (provider) vaults never get origin rows and are never
-- deleted permanently through Opengeni.
--
-- Each changed routine's body is copied from its latest definition
-- (apply_secret_answers and record_vault_secret_use: 1555;
-- read_vault_field_ciphertext: 1563; upsert_vault_item, archive_vault_item,
-- delete_vault_item_permanently and move_vault_item: 0977_baseline_01) with
-- only the origin bookkeeping and the locks added. Same signatures, so owners
-- and grants stay; search paths are pinned again below. No new runtime
-- routine: the previous release's readiness rejects an unknown SECURITY
-- DEFINER routine the runtime can execute (docs/migrations-expand-contract.md).
--
-- Rolling: the previous release never sends chatOrigin and never asks to
-- erase as an agent, so it only ever sees rows it ignores; its archive and
-- delete behave as before. Its use of an item erased a moment earlier is
-- refused as not found, as any later use would be, and so is its write to
-- such an item.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE vault_item_chat_origins (
  item_id uuid NOT NULL,
  account_id uuid NOT NULL,
  vault_id uuid NOT NULL,
  session_id uuid NOT NULL,
  created_via text NOT NULL,
  item_generation bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vault_item_chat_origins_pkey PRIMARY KEY (item_id),
  CONSTRAINT vault_item_chat_origins_created_via_check
    CHECK (created_via IN ('secret_question', 'secret_save')),
  CONSTRAINT vault_item_chat_origins_account_id_fkey FOREIGN KEY (account_id)
    REFERENCES managed_accounts(id) ON DELETE CASCADE,
  CONSTRAINT vault_item_chat_origins_item_id_fkey FOREIGN KEY (item_id)
    REFERENCES vault_items(id) ON DELETE CASCADE
);
COMMENT ON TABLE vault_item_chat_origins IS 'Vault items a chat created and may still erase for good; any outside write or use removes the row.';

-- Like the other vault tables: reached only by the owner inside a vault
-- routine's capability. Forgetting an origin only ever turns an erase back
-- into an archive, so a read capability (agent reads) may delete rows too.
ALTER TABLE vault_item_chat_origins ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault_item_chat_origins FORCE ROW LEVEL SECURITY;
DO $chat_origin_policies$
BEGIN
  EXECUTE format('CREATE POLICY vault_authority_capability_read ON vault_item_chat_origins FOR SELECT TO %I USING ((CURRENT_USER = %L::name) AND opengeni_private.vault_authority_capability_active())', current_user, current_user);
  EXECUTE format('CREATE POLICY vault_authority_capability_forget ON vault_item_chat_origins FOR DELETE TO %I USING ((CURRENT_USER = %L::name) AND opengeni_private.vault_authority_capability_active())', current_user, current_user);
  EXECUTE format('CREATE POLICY vault_authority_capability_write ON vault_item_chat_origins TO %I USING ((CURRENT_USER = %L::name) AND opengeni_private.vault_authority_capability_active(''write''::text)) WITH CHECK ((CURRENT_USER = %L::name) AND opengeni_private.vault_authority_capability_active(''write''::text))', current_user, current_user, current_user);
END $chat_origin_policies$;

REVOKE ALL ON TABLE vault_item_chat_origins FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE vault_item_chat_origins FROM opengeni_app';
  END IF;
END
$$;

-- After a write: a new item a chat created gets its origin; a write that
-- chat made itself (p_session and p_via) moves the origin to the new
-- generation; any other write forgets it.
CREATE FUNCTION opengeni_private.vault_item_origin_after_write(
  p_item vault_items, p_previous_generation bigint, p_session uuid, p_via text
) RETURNS void
    LANGUAGE plpgsql
    SET search_path FROM CURRENT
    AS $$
BEGIN
  IF p_previous_generation IS NULL THEN
    IF p_session IS NOT NULL AND p_via IS NOT NULL AND p_item.type <> 'passkey'
      AND EXISTS (SELECT 1 FROM vaults vault WHERE vault.id = p_item.vault_id AND vault.source = 'opengeni') THEN
      INSERT INTO vault_item_chat_origins (item_id, account_id, vault_id, session_id, created_via, item_generation)
      VALUES (p_item.id, p_item.account_id, p_item.vault_id, p_session, p_via, p_item.generation);
    END IF;
    RETURN;
  END IF;
  IF p_session IS NOT NULL AND p_via IS NOT NULL THEN
    UPDATE vault_item_chat_origins origin SET item_generation = p_item.generation
    WHERE origin.item_id = p_item.id AND origin.session_id = p_session
      AND origin.vault_id = p_item.vault_id AND origin.item_generation = p_previous_generation;
  END IF;
  DELETE FROM vault_item_chat_origins origin
  WHERE origin.item_id = p_item.id AND origin.item_generation IS DISTINCT FROM p_item.generation;
END
$$;

-- A use or read outside the chat that created an item forgets its origin.
CREATE FUNCTION opengeni_private.vault_item_origins_used(p_context jsonb, p_items uuid[]) RETURNS void
    LANGUAGE sql
    SET search_path FROM CURRENT
    AS $$
  DELETE FROM vault_item_chat_origins origin
  WHERE origin.item_id = ANY (p_items)
    AND origin.account_id = (p_context ->> 'accountId')::uuid
    AND origin.session_id IS DISTINCT FROM CASE WHEN p_context ->> 'kind' = 'attempt'
      THEN (p_context ->> 'sessionId')::uuid END
$$;

CREATE OR REPLACE FUNCTION apply_secret_answers(p_session uuid, p_turn uuid, p_answers jsonb, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  asking jsonb;
  answer jsonb;
  item_input jsonb;
  target text;
  restricted boolean;
  vault_row vaults;
  existing vault_items;
  item_row vault_items;
  results jsonb := '[]'::jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  asking := opengeni_private.vault_turn_context((context ->> 'accountId')::uuid,
    (context ->> 'workspaceId')::uuid, p_session, p_turn);
  restricted := asking ->> 'taskMode' = 'answer';
  FOR answer IN SELECT element FROM pg_catalog.jsonb_array_elements(coalesce(p_answers, '[]'::jsonb)) element LOOP
    target := coalesce(answer ->> 'saveTo', 'user');
    IF target = 'user' AND (asking ->> 'subjectId') IS DISTINCT FROM (context ->> 'subjectId') THEN
      PERFORM opengeni_private.vault_raise('vault_permission_denied',
        'only the person this task works for can save an Only-me answer; save it to the task or the workspace instead');
    END IF;
    IF answer ->> 'vaultId' IS NOT NULL THEN
      vault_row := opengeni_private.vault_reachable_row(context, (answer ->> 'vaultId')::uuid);
    ELSIF target = 'task' THEN
      vault_row := opengeni_private.vault_ensure_task(context, p_session);
    ELSE
      vault_row := opengeni_private.vault_ensure_default(context, target);
      vault_row := opengeni_private.vault_reachable_row(context, vault_row.id);
    END IF;
    IF NOT opengeni_private.human_input_secret_target_reachable(asking, context, target, vault_row.id) THEN
      PERFORM opengeni_private.vault_raise('vault_permission_denied', 'this task cannot use the chosen vault');
    END IF;
    PERFORM opengeni_private.vault_assert_writable(context, vault_row);
    item_input := (answer -> 'item') - 'expectedGeneration'
      || pg_catalog.jsonb_build_object('createdByKind', 'human');
    existing := NULL;
    -- 2060: locked, so an item erased meanwhile is not found and a new one is made.
    SELECT item.* INTO existing FROM vault_items item
    WHERE item.vault_id = vault_row.id AND item.archived_at IS NULL
      AND item.name_key = vault_name_key(item_input ->> 'name')
    FOR UPDATE;
    IF restricted AND existing.id IS NOT NULL THEN
      -- Never turn a pre-existing Task item (including its other fields or
      -- older versions) into an answer for a restricted session.
      item_input := item_input || pg_catalog.jsonb_build_object('name',
        pg_catalog.left(item_input ->> 'name', 83) || ' ' || pg_catalog.gen_random_uuid()::text);
      existing := NULL;
    END IF;
    item_row := opengeni_private.vault_write_item(context, vault_row, existing, item_input);
    IF restricted THEN
      UPDATE vault_items SET secure_answer_session_id = p_session,
        secure_answer_generation = item_row.generation WHERE id = item_row.id;
    END IF;
    -- 2060: the asking chat created this item, or answered into one it created.
    PERFORM opengeni_private.vault_item_origin_after_write(item_row, existing.generation,
      p_session, 'secret_question');
    results := results || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
      'questionId', answer ->> 'questionId',
      'created', existing.id IS NULL,
      'item', opengeni_private.vault_item_json(item_row, false)));
  END LOOP;
  PERFORM opengeni_private.vault_capability_close();
  RETURN results;
END
$$;

CREATE OR REPLACE FUNCTION upsert_vault_item(p jsonb, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  vault_row vaults;
  existing vault_items;
  item_row vault_items;
  result jsonb;
  origin_session uuid;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  IF p ->> 'itemId' IS NOT NULL THEN
    existing := opengeni_private.vault_reachable_item(context, (p ->> 'itemId')::uuid);
    -- 2060: lock the item; one erased while this waited is gone.
    SELECT item.* INTO existing FROM vault_items item WHERE item.id = existing.id FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM opengeni_private.vault_raise('vault_item_not_found', 'item not found',
        pg_catalog.jsonb_build_object('itemId', p ->> 'itemId'));
    END IF;
    vault_row := opengeni_private.vault_reachable_row(context, existing.vault_id);
  ELSE
    vault_row := opengeni_private.vault_reachable_row(context, (p ->> 'vaultId')::uuid);
    IF p ->> 'mode' = 'upsert' THEN
      -- 2060: locked, so an item erased meanwhile is not found and a new one is made.
      SELECT item.* INTO existing FROM vault_items item
      WHERE item.vault_id = vault_row.id AND item.archived_at IS NULL
        AND item.name_key = vault_name_key(p ->> 'name')
      FOR UPDATE;
    END IF;
  END IF;
  PERFORM opengeni_private.vault_assert_writable(context, vault_row);
  item_row := opengeni_private.vault_write_item(context, vault_row, existing, p);
  -- 2060: only secret_save from a chat's own attempt starts or keeps an origin.
  IF context ->> 'kind' = 'attempt' AND p ->> 'chatOrigin' = 'secret_save' THEN
    origin_session := (context ->> 'sessionId')::uuid;
  END IF;
  PERFORM opengeni_private.vault_item_origin_after_write(item_row, existing.generation,
    origin_session, CASE WHEN origin_session IS NOT NULL THEN 'secret_save' END);
  result := opengeni_private.vault_item_json(item_row, true)
    || pg_catalog.jsonb_build_object('created', existing.id IS NULL);
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

CREATE OR REPLACE FUNCTION delete_vault_item_permanently(p_item uuid, p_principal jsonb DEFAULT NULL::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  item_row vault_items;
  vault_row vaults;
  origin_row vault_item_chat_origins;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  item_row := opengeni_private.vault_reachable_item(context, p_item);
  vault_row := opengeni_private.vault_reachable_row(context, item_row.vault_id);
  PERFORM opengeni_private.vault_assert_writable(context, vault_row);
  IF context ->> 'kind' = 'attempt' THEN
    -- 2060: an agent erases only an item its own chat created, still where
    -- it was created and unchanged and unused outside that chat since.
    SELECT item.* INTO item_row FROM vault_items item WHERE item.id = item_row.id FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM opengeni_private.vault_raise('vault_item_not_found', 'item not found',
        pg_catalog.jsonb_build_object('itemId', p_item));
    END IF;
    SELECT origin.* INTO origin_row FROM vault_item_chat_origins origin
    WHERE origin.item_id = item_row.id
      AND origin.session_id = (context ->> 'sessionId')::uuid
      AND origin.vault_id = item_row.vault_id
      AND origin.item_generation = item_row.generation
    FOR UPDATE;
    IF origin_row.item_id IS NULL OR item_row.archived_at IS NOT NULL OR vault_row.source <> 'opengeni' THEN
      PERFORM opengeni_private.vault_raise('vault_permission_denied',
        'only an item this chat created, unchanged and unused elsewhere since, can be erased',
        pg_catalog.jsonb_build_object('itemId', item_row.id, 'reason', 'not_created_in_this_chat'));
    END IF;
  ELSIF item_row.archived_at IS NULL THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'archive the item before deleting it',
      pg_catalog.jsonb_build_object('itemId', item_row.id));
  END IF;
  DELETE FROM vault_items WHERE id = item_row.id;
  PERFORM opengeni_private.vault_audit(item_row.account_id, (context ->> 'workspaceId')::uuid,
    context ->> 'subjectId', 'vault.item.deleted', 'vault_item', item_row.id::text,
    pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'itemId', item_row.id, 'itemName', item_row.name)
    || CASE WHEN origin_row.item_id IS NULL THEN '{}'::jsonb ELSE pg_catalog.jsonb_build_object(
      'sessionId', origin_row.session_id, 'createdVia', origin_row.created_via) END);
  PERFORM opengeni_private.vault_capability_close();
END
$$;

CREATE OR REPLACE FUNCTION record_vault_secret_use(p_principal jsonb, p_use jsonb, p_items jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  touched integer;
  requested uuid[];
  saved_ids text[];
  saved_keys text[];
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  IF p_use ->> 'surface' = 'reference_saved' THEN
    -- 2060: a reference stored for later (a credential profile, a schedule)
    -- is a use outside any one chat. Account-wide: a workspace profile may
    -- later reach an item the saving person can't reach now. Items match by
    -- id or by any name in the reference, so this may forget more than the
    -- reference resolves to; forgetting only ever turns an erase back into
    -- an archive. No value was used, so last use and the use audit stay as
    -- they are.
    saved_ids := ARRAY(
      SELECT element ->> 'itemId'
      FROM pg_catalog.jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) element
      WHERE element ->> 'itemId' IS NOT NULL);
    saved_keys := ARRAY(
      SELECT vault_name_key(saved_name)
      FROM pg_catalog.jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) element,
        pg_catalog.jsonb_array_elements_text(coalesce(element -> 'names', '[]'::jsonb)) saved_name);
    DELETE FROM vault_item_chat_origins origin
    USING vault_items item
    WHERE item.id = origin.item_id
      AND origin.account_id = (context ->> 'accountId')::uuid
      AND (item.id::text = ANY (saved_ids)
        OR item.name_key = ANY (saved_keys)
        OR EXISTS (SELECT 1 FROM vault_item_name_aliases alias
          WHERE alias.item_id = item.id AND alias.name_key = ANY (saved_keys)));
    PERFORM opengeni_private.vault_capability_close();
    RETURN;
  END IF;
  UPDATE vault_items item SET last_used_at = pg_catalog.now()
  WHERE item.id IN (
      SELECT (element ->> 'itemId')::uuid FROM pg_catalog.jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) element
    )
    AND item.account_id = (context ->> 'accountId')::uuid
    AND (item.vault_id IN (SELECT reach.vault_id FROM opengeni_private.vault_reach(context) reach)
      OR opengeni_private.vault_secure_answer_matches(context, item));
  GET DIAGNOSTICS touched = ROW_COUNT;
  -- 2060: the value is delivered only while every item still exists. The
  -- update above waits for an erase in progress, so an erase that won leaves
  -- its item missing here and this use is refused.
  requested := ARRAY(
    SELECT DISTINCT (element ->> 'itemId')::uuid
    FROM pg_catalog.jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) element
    WHERE element ->> 'itemId' IS NOT NULL);
  IF EXISTS (
    SELECT 1 FROM pg_catalog.unnest(requested) wanted(item_id)
    WHERE NOT EXISTS (SELECT 1 FROM vault_items item
      WHERE item.id = wanted.item_id AND item.account_id = (context ->> 'accountId')::uuid)
  ) THEN
    PERFORM opengeni_private.vault_raise('vault_item_not_found', 'the item was deleted while it was being used');
  END IF;
  -- 2060: a use outside the chat that created an item keeps it archive-only.
  PERFORM opengeni_private.vault_item_origins_used(context, requested);
  PERFORM opengeni_private.vault_audit((context ->> 'accountId')::uuid, (context ->> 'workspaceId')::uuid,
    context ->> 'subjectId', 'vault.secret.used', 'vault_item', NULL,
    coalesce(p_use, '{}'::jsonb) || pg_catalog.jsonb_build_object(
      'principalKind', context ->> 'kind',
      'sessionId', coalesce(context ->> 'sessionId', p_principal ->> 'sessionId'),
      'turnId', p_principal ->> 'turnId',
      'attemptId', p_principal ->> 'attemptId',
      'siteId', p_principal ->> 'siteId',
      'connectionId', p_principal ->> 'connectionId',
      'count', pg_catalog.jsonb_array_length(coalesce(p_items, '[]'::jsonb)),
      'itemsTouched', touched,
      'items', coalesce(p_items, '[]'::jsonb)));
  PERFORM opengeni_private.vault_capability_close();
END
$$;

CREATE OR REPLACE FUNCTION read_vault_field_ciphertext(p_field uuid, p_version integer, p_purpose text, p_principal jsonb DEFAULT NULL::jsonb, p_metadata jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  field_row vault_item_fields;
  item_row vault_items;
  vault_row vaults;
  wanted integer;
  cipher text;
  result jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('read');
  context := opengeni_private.vault_context(p_principal);
  IF p_purpose NOT IN ('reveal', 'agent_read', 'internal') OR p_purpose IS NULL THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'unknown read purpose');
  END IF;
  SELECT field.* INTO field_row FROM vault_item_fields field
  WHERE field.id = p_field AND field.account_id = (context ->> 'accountId')::uuid;
  IF NOT FOUND THEN
    PERFORM opengeni_private.vault_raise('vault_field_not_found', 'field not found',
      pg_catalog.jsonb_build_object('fieldId', p_field));
  END IF;
  item_row := opengeni_private.vault_reachable_item(context, field_row.item_id);
  SELECT vault.* INTO vault_row FROM vaults vault WHERE vault.id = item_row.vault_id;
  -- Use-only items: values are used by reference, never shown or read out.
  IF p_purpose IN ('reveal', 'agent_read') AND EXISTS (
    SELECT 1 FROM vault_item_use_only mark
    WHERE mark.account_id = item_row.account_id AND mark.item_id = item_row.id
  ) THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied',
      item_row.name || ' is use-only: its values can be used by reference, never shown or copied',
      pg_catalog.jsonb_build_object('itemId', item_row.id, 'reason', 'use_only'));
  END IF;
  -- 2060: reading the value outside the chat that created the item (an
  -- agent's read or a person's reveal), or reading it to copy it (internal),
  -- keeps the item archive-only. Done before the version is read, so an
  -- erase in progress either deletes the value first or waits and then only
  -- archives.
  IF p_purpose IN ('agent_read', 'reveal') THEN
    PERFORM opengeni_private.vault_item_origins_used(context, ARRAY[item_row.id]);
  ELSIF p_purpose = 'internal' THEN
    DELETE FROM vault_item_chat_origins origin WHERE origin.item_id = item_row.id;
  END IF;
  IF field_row.current_version IS NOT NULL THEN
    wanted := coalesce(p_version, field_row.current_version);
    SELECT version.value_encrypted INTO cipher FROM vault_field_versions version
    WHERE version.field_id = field_row.id AND version.version = wanted;
    IF cipher IS NULL THEN
      PERFORM opengeni_private.vault_raise('vault_field_not_found', 'version not found',
        pg_catalog.jsonb_build_object('fieldId', p_field, 'version', wanted));
    END IF;
  ELSIF p_version IS NOT NULL THEN
    PERFORM opengeni_private.vault_raise('vault_field_not_found', 'connected fields have no stored versions',
      pg_catalog.jsonb_build_object('fieldId', p_field));
  END IF;
  IF p_purpose <> 'internal' THEN
    PERFORM opengeni_private.vault_audit(item_row.account_id, (context ->> 'workspaceId')::uuid,
      context ->> 'subjectId',
      CASE p_purpose WHEN 'reveal' THEN 'vault.field.revealed' ELSE 'vault.secret.read' END,
      'vault_item', item_row.id::text,
      coalesce(p_metadata, '{}'::jsonb) || pg_catalog.jsonb_build_object(
        'vaultId', vault_row.id, 'itemId', item_row.id, 'itemName', item_row.name,
        'fieldId', field_row.id, 'fieldName', field_row.name, 'version', wanted,
        'sessionId', context ->> 'sessionId'));
  END IF;
  result := pg_catalog.jsonb_build_object(
    'valueEncrypted', cipher,
    'version', wanted,
    'currentVersion', field_row.current_version,
    'kind', field_row.kind,
    'fieldId', field_row.id,
    'fieldName', field_row.name,
    'fileName', field_row.file_name,
    'itemId', item_row.id,
    'itemName', item_row.name,
    'itemType', item_row.type,
    'vaultId', vault_row.id,
    'vaultName', vault_row.name,
    'vaultOwnerKind', vault_row.owner_kind,
    'source', vault_row.source,
    'providerConnectionId', vault_row.provider_connection_id,
    'providerVaultRef', vault_row.provider_vault_ref,
    'providerCacheEpoch', vault_row.provider_cache_epoch::text,
    'providerItemRef', item_row.provider_item_ref,
    'providerFieldRef', field_row.provider_field_ref
  );
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

REVOKE ALL ON FUNCTION opengeni_private.vault_item_origin_after_write(vault_items, bigint, uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION move_vault_item(p_item uuid, p_target_vault uuid, p_mode text, p_new_name text, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  item_row vault_items;
  source_vault vaults;
  target_vault vaults;
  new_name text;
  item_count integer;
  copy_row vault_items;
  field_row record;
  new_field_id uuid;
  primary_name_key text;
  result jsonb;
  items_limit integer := opengeni_private.vault_limit('itemsPerVault', 2000);
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  IF p_mode NOT IN ('move', 'copy') OR p_mode IS NULL THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'mode is "move" or "copy"');
  END IF;
  item_row := opengeni_private.vault_reachable_item(context, p_item);
  -- 2060: lock the source, so an erase can't delete it halfway through; one
  -- erased while this waited is gone.
  IF p_mode = 'move' THEN
    SELECT item.* INTO item_row FROM vault_items item WHERE item.id = item_row.id FOR UPDATE;
  ELSE
    SELECT item.* INTO item_row FROM vault_items item WHERE item.id = item_row.id FOR SHARE;
  END IF;
  IF NOT FOUND THEN
    PERFORM opengeni_private.vault_raise('vault_item_not_found', 'item not found',
      pg_catalog.jsonb_build_object('itemId', p_item));
  END IF;
  source_vault := opengeni_private.vault_reachable_row(context, item_row.vault_id);
  target_vault := opengeni_private.vault_reachable_row(context, p_target_vault);
  IF item_row.archived_at IS NOT NULL THEN
    PERFORM opengeni_private.vault_raise('vault_item_not_found', 'item is archived; restore it first',
      pg_catalog.jsonb_build_object('itemId', item_row.id, 'archived', true));
  END IF;
  IF p_mode = 'move' OR source_vault.source <> 'opengeni' THEN
    PERFORM opengeni_private.vault_assert_writable(context, source_vault);
  END IF;
  PERFORM opengeni_private.vault_assert_writable(context, target_vault);
  new_name := coalesce(p_new_name, item_row.name);
  PERFORM opengeni_private.vault_assert_name(new_name, 'Item');
  IF p_mode = 'move' AND target_vault.id = source_vault.id AND vault_name_key(new_name) = item_row.name_key THEN
    result := opengeni_private.vault_item_json(item_row, true);
    PERFORM opengeni_private.vault_capability_close();
    RETURN result;
  END IF;
  -- 2060: a moved or copied item is no longer only its chat's to erase, also
  -- when that chat moves or copies it. Forgotten before the values are read,
  -- so an erase in progress either deletes them first or waits and archives.
  DELETE FROM vault_item_chat_origins origin WHERE origin.item_id = item_row.id;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('vault-items:' || target_vault.id::text, 0));
  IF EXISTS (SELECT 1 FROM vault_items item WHERE item.vault_id = target_vault.id
    AND item.archived_at IS NULL AND item.name_key = vault_name_key(new_name)
    AND item.id <> item_row.id) THEN
    PERFORM opengeni_private.vault_raise('vault_item_name_conflict',
      'an item with this name already exists in the target vault',
      pg_catalog.jsonb_build_object('name', new_name, 'vaultId', target_vault.id));
  END IF;
  IF target_vault.id <> source_vault.id OR p_mode = 'copy' THEN
    SELECT pg_catalog.count(*) INTO item_count FROM vault_items item WHERE item.vault_id = target_vault.id;
    IF item_count >= items_limit THEN
      PERFORM opengeni_private.vault_raise('vault_limit_reached',
        'at most ' || items_limit || ' items per vault',
        pg_catalog.jsonb_build_object('limit', items_limit, 'vaultId', target_vault.id));
    END IF;
  END IF;

  IF p_mode = 'move' THEN
    DELETE FROM vault_item_name_aliases alias WHERE alias.item_id = item_row.id;
    DELETE FROM vault_passkey_leases WHERE item_id = item_row.id;
    UPDATE vault_items SET vault_id = target_vault.id, name = new_name,
      generation = generation + 1, updated_at = pg_catalog.now()
    WHERE id = item_row.id RETURNING * INTO item_row;
    PERFORM opengeni_private.vault_audit(item_row.account_id, (context ->> 'workspaceId')::uuid,
      context ->> 'subjectId', 'vault.item.moved', 'vault_item', item_row.id::text,
      pg_catalog.jsonb_build_object('itemId', item_row.id, 'itemName', item_row.name,
        'fromVaultId', source_vault.id, 'toVaultId', target_vault.id));
    result := opengeni_private.vault_item_json(item_row, true);
  ELSE
    SELECT field.name_key INTO primary_name_key FROM vault_item_fields field WHERE field.id = item_row.primary_field_id;
    INSERT INTO vault_items (account_id, vault_id, type, name, websites, expires_at, passkey_sign_count, created_by_subject_id,
      category)
    VALUES (target_vault.account_id, target_vault.id, item_row.type, new_name, item_row.websites,
      item_row.expires_at, item_row.passkey_sign_count, context ->> 'subjectId', item_row.category)
    RETURNING * INTO copy_row;
    FOR field_row IN
      SELECT field.*, version.value_encrypted
      FROM vault_item_fields field
      JOIN vault_field_versions version ON version.field_id = field.id AND version.version = field.current_version
      WHERE field.item_id = item_row.id
      ORDER BY field.position, field.name_key
    LOOP
      INSERT INTO vault_item_fields (account_id, item_id, name, kind, position, current_version, file_name, file_size)
      VALUES (copy_row.account_id, copy_row.id, field_row.name, field_row.kind, field_row.position, 1,
        field_row.file_name, field_row.file_size)
      RETURNING id INTO new_field_id;
      INSERT INTO vault_field_versions (field_id, version, account_id, value_encrypted, created_by_kind, created_by_subject_id)
      VALUES (new_field_id, 1, copy_row.account_id, field_row.value_encrypted,
        CASE context ->> 'kind' WHEN 'attempt' THEN 'agent' ELSE 'human' END, context ->> 'subjectId');
      IF field_row.name_key = primary_name_key THEN
        UPDATE vault_items SET primary_field_id = new_field_id WHERE id = copy_row.id;
      END IF;
    END LOOP;
    SELECT item.* INTO copy_row FROM vault_items item WHERE item.id = copy_row.id;
    PERFORM opengeni_private.vault_audit(copy_row.account_id, (context ->> 'workspaceId')::uuid,
      context ->> 'subjectId', 'vault.item.copied', 'vault_item', copy_row.id::text,
      pg_catalog.jsonb_build_object('itemId', copy_row.id, 'itemName', copy_row.name,
        'sourceItemId', item_row.id, 'fromVaultId', source_vault.id, 'toVaultId', target_vault.id));
    result := opengeni_private.vault_item_json(copy_row, true);
  END IF;
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

REVOKE ALL ON FUNCTION opengeni_private.vault_item_origins_used(jsonb, uuid[]) FROM PUBLIC;

CREATE OR REPLACE FUNCTION archive_vault_item(p_item uuid, p_principal jsonb DEFAULT NULL::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  item_row vault_items;
  vault_row vaults;
  result jsonb;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  item_row := opengeni_private.vault_reachable_item(context, p_item);
  -- 2060: lock the item; one erased while this waited is gone.
  SELECT item.* INTO item_row FROM vault_items item WHERE item.id = item_row.id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM opengeni_private.vault_raise('vault_item_not_found', 'item not found',
      pg_catalog.jsonb_build_object('itemId', p_item));
  END IF;
  vault_row := opengeni_private.vault_reachable_row(context, item_row.vault_id);
  PERFORM opengeni_private.vault_assert_writable(context, vault_row);
  IF item_row.archived_at IS NULL THEN
    UPDATE vault_items SET archived_at = pg_catalog.now(), generation = generation + 1, updated_at = pg_catalog.now()
    WHERE id = item_row.id RETURNING * INTO item_row;
    DELETE FROM vault_passkey_leases WHERE item_id = item_row.id;
    PERFORM opengeni_private.vault_audit(item_row.account_id, (context ->> 'workspaceId')::uuid,
      context ->> 'subjectId', 'vault.item.archived', 'vault_item', item_row.id::text,
      pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'itemId', item_row.id, 'itemName', item_row.name,
        'sessionId', context ->> 'sessionId'));
  END IF;
  result := opengeni_private.vault_item_json(item_row, false);
  -- 2060: tells an agent whether its own chat created the item, so
  -- secret_delete can say an item it was asked to erase is archived already.
  -- Only the calling chat's own origin rows are read.
  IF context ->> 'kind' = 'attempt' AND EXISTS (
    SELECT 1 FROM vault_item_chat_origins origin
    WHERE origin.item_id = item_row.id
      AND origin.session_id = (context ->> 'sessionId')::uuid
      AND origin.vault_id = item_row.vault_id
  ) THEN
    result := result || pg_catalog.jsonb_build_object('createdInThisChat', true);
  END IF;
  PERFORM opengeni_private.vault_capability_close();
  RETURN result;
END
$$;

DO $chat_origin_search_paths$
DECLARE
  signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'opengeni_private.vault_item_origin_after_write(vault_items, bigint, uuid, text)',
    'opengeni_private.vault_item_origins_used(jsonb, uuid[])',
    'apply_secret_answers(uuid, uuid, jsonb, jsonb)',
    'upsert_vault_item(jsonb, jsonb)',
    'archive_vault_item(uuid, jsonb)',
    'delete_vault_item_permanently(uuid, jsonb)',
    'record_vault_secret_use(jsonb, jsonb, jsonb)',
    'read_vault_field_ciphertext(uuid, integer, text, jsonb, jsonb)',
    'move_vault_item(uuid, uuid, text, text, jsonb)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, %I, opengeni_private, pg_temp',
      signature, current_schema());
  END LOOP;
END $chat_origin_search_paths$;
