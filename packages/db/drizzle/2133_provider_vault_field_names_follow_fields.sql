-- deployment-mode: rolling
-- A connected vault's field keeps its name for as long as the provider lists
-- the field. A saved reference such as `Door/pin` therefore never moves to
-- another field of the same item when fields that share a name are reordered
-- or one of them is deleted in the password manager.
--
-- Until now every sync bound each listed name to the field listed under it:
-- the adapters number duplicate names in listing order ("pin", "pin (2)"),
-- and the mirror upserted fields by name. Reordering two "pin" fields, or
-- deleting the first, pointed `Door/pin` at the other field with no error.
--
-- Fields are now matched by their provider field id (provider_field_ref),
-- as items already are by provider_item_ref:
--   * A listed field that is already mirrored keeps its stored name while its
--     listed name differs only in trailing numbers ("pin", "pin (2)",
--     "pin (2) (2)"), whole or cut off partway by the length limit. Any other
--     rename names it like a new field.
--   * A new field takes its listed name unless that name is taken or it is
--     listed as one of several that share a name of which one is mirrored
--     already; then it takes one above the highest number in use there
--     ("pin (3)" next to "pin" and "pin (2)"), or keeps its listed number
--     when that is above every mirrored one. A title that itself ends in a
--     number ("Tax (2022)") is no such duplicate and keeps it, as far as the
--     listing can tell: it lists no "Tax" and "Tax (2)" ... "Tax (2021)".
--   * A deleted field's row goes, and no remaining field takes its name, so a
--     reference to it fails with "not found". Nothing remembers names beyond
--     the fields that exist: once the deleted field was the highest-numbered
--     (or the only) one, a new field can take its name again.
--   * A field listed without an id, or with an id an earlier field of the item
--     already used, keeps the row that has its name, or else the first unused
--     one that differs only in trailing numbers.
--   * Names over 112 characters are cut before their trailing numbers, not
--     through them, so long duplicates are told apart (and mirrored) too.
--     Limit: the adapters cut at 120 UTF-16 units before normalizing, where
--     an emoji, or a letter plus a combining accent, counts as two. So
--     same-named fields with titles that long and five or more of those can
--     still trade names when reordered.
--     Limit: when such a cut goes through a number the title itself ends in,
--     the numbered fields no longer share a stem with the title. A new field
--     with that title can then take the name of any deleted one, not only of
--     the highest-numbered; a remaining field still never does.
--   * The item's own value (a reference without a field) and its one-time
--     code stay on their field when same-named fields are reordered. When
--     that field is deleted they follow the item's next one.
-- Stored names do not change: on the first sync after this migration, a field
-- whose listing is unchanged keeps exactly its name and row. Field rows now
-- follow provider fields, so a mirrored field keeps its row id.
--
-- Keeper, Proton Pass and Bitwarden have no ids for custom fields; their
-- adapters derive one from the label and its occurrence (`c:pin`, `c:pin#2`),
-- so fields that share a label keep positional names there as before.
--
-- Only the routine body changes: same signature, owner, grants and search
-- path, the same input from every application version, and no table or data
-- change. Earlier releases running against this routine send what they always
-- sent and read the same columns.
CREATE OR REPLACE FUNCTION upsert_provider_vault_items(p_vault uuid, p_content_version text, p_items jsonb, p_principal jsonb DEFAULT NULL::jsonb) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  context jsonb;
  vault_row vaults;
  item_input jsonb;
  field_input jsonb;
  item_row vault_items;
  base_name text;
  candidate text;
  suffix integer;
  item_type text;
  item_category text;
  item_passkeys jsonb;
  field_name text;
  kept_refs text[] := '{}';
  -- One item's listed fields, in listing order: sanitized name, its key, the
  -- field id (NULL when missing or repeated), the id as listed, the kind.
  in_names text[];
  in_keys text[];
  in_refs text[];
  in_raw_refs text[];
  in_kinds text[];
  -- The item's mirrored fields.
  ex_ids uuid[];
  ex_names text[];
  ex_keys text[];
  ex_refs text[];
  ex_taken boolean[];
  -- Per listed field: the mirrored row it keeps, and its final name.
  bound_ids uuid[];
  final_names text[];
  -- Per listed field: the name without the number a duplicate got, and the
  -- key of that; and the keys without any trailing numbers, to match rows.
  in_bases text[];
  in_families text[];
  in_stems text[];
  ex_stems text[];
  -- Name keys given out so far, and the families that had a
  -- mirrored field.
  claimed text[];
  kept_families text[];
  family_key text;
  raw_name text;
  number_text text;
  previous_primary uuid;
  previous_totp uuid;
  picked_primary uuid;
  first_totp uuid;
  default_field text;
  field_count integer;
  matched integer;
  next_number integer;
  kept_number integer;
BEGIN
  PERFORM opengeni_private.vault_capability_open('write');
  context := opengeni_private.vault_context(p_principal);
  vault_row := opengeni_private.vault_reachable_row(context, p_vault);
  IF vault_row.source = 'opengeni' THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'only connected vaults have a provider mirror');
  END IF;
  SELECT locked.* INTO vault_row FROM vaults locked
  WHERE locked.id = vault_row.id
  FOR NO KEY UPDATE OF locked;
  IF vault_row.id IS NULL THEN
    PERFORM opengeni_private.vault_raise('vault_not_found', 'vault not found');
  ELSIF vault_row.source = 'opengeni' THEN
    PERFORM opengeni_private.vault_raise('vault_permission_denied', 'only connected vaults have a provider mirror');
  END IF;
  IF pg_catalog.jsonb_typeof(coalesce(p_items, '[]'::jsonb)) <> 'array' THEN
    PERFORM opengeni_private.vault_raise('provider_inventory_incomplete',
      'the provider inventory is malformed; the previous inventory was kept');
  ELSIF pg_catalog.jsonb_array_length(p_items) > 2000 THEN
    PERFORM opengeni_private.vault_raise('provider_inventory_incomplete',
      'a connected vault mirrors at most 2000 items; the previous inventory was kept',
      pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'limit', 2000));
  END IF;
  kept_refs := ARRAY(SELECT element ->> 'providerItemRef'
    FROM pg_catalog.jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) element);
  -- Items gone from the provider free their names before anything is renamed.
  DELETE FROM vault_items item
  WHERE item.vault_id = vault_row.id AND item.provider_item_ref IS NOT NULL
    AND NOT (item.provider_item_ref = ANY (kept_refs));
  -- Names are sticky (references keep working): items already mirrored keep
  -- their "Name" or "Name (n)" first, then new items take the next free suffix.
  FOR item_input IN
    SELECT element FROM pg_catalog.jsonb_array_elements(coalesce(p_items, '[]'::jsonb))
      WITH ORDINALITY AS input(element, ordinal)
    ORDER BY nullif(input.element ->> 'archivedAt', '') IS NOT NULL DESC,
      EXISTS (SELECT 1 FROM vault_items mirrored WHERE mirrored.vault_id = vault_row.id
      AND mirrored.provider_item_ref = input.element ->> 'providerItemRef') DESC, input.ordinal
  LOOP
    item_type := CASE WHEN item_input ->> 'type' IN ('login', 'api_key', 'note', 'file', 'card', 'identity',
        'ssh_key') THEN item_input ->> 'type' ELSE 'login' END;
    item_category := CASE WHEN item_input ->> 'category' ~ '^[a-z][a-z0-9_]{0,63}$'
      THEN item_input ->> 'category' END;
    -- Metadata only, at most 32 per item; an empty list is stored as NULL.
    item_passkeys := CASE WHEN pg_catalog.jsonb_typeof(item_input -> 'passkeys') = 'array' THEN (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'credentialId', passkey.value ->> 'credentialId',
          'rpId', pg_catalog.lower(passkey.value ->> 'rpId'),
          'userName', CASE WHEN pg_catalog.jsonb_typeof(passkey.value -> 'userName') = 'string'
            THEN pg_catalog.left(passkey.value ->> 'userName', 512) END)
        ORDER BY passkey.ordinal)
      FROM pg_catalog.jsonb_array_elements(item_input -> 'passkeys')
        WITH ORDINALITY AS passkey(value, ordinal)
      WHERE passkey.ordinal <= 32
        AND pg_catalog.jsonb_typeof(passkey.value -> 'credentialId') = 'string'
        AND passkey.value ->> 'credentialId' ~ '^[A-Za-z0-9_-]+$'
        AND pg_catalog.length(passkey.value ->> 'credentialId') <= 1366
        AND pg_catalog.jsonb_typeof(passkey.value -> 'rpId') = 'string'
        AND pg_catalog.length(passkey.value ->> 'rpId') BETWEEN 1 AND 253) END;
    item_row := NULL;
    SELECT item.* INTO item_row FROM vault_items item
    WHERE item.vault_id = vault_row.id AND item.provider_item_ref = item_input ->> 'providerItemRef';
    base_name := opengeni_private.vault_sanitize_legacy_name(item_input ->> 'name');
    IF item_row.id IS NOT NULL
      AND (item_row.name_key = vault_name_key(base_name)
        OR (pg_catalog.left(item_row.name_key, pg_catalog.length(vault_name_key(base_name)) + 2)
              = vault_name_key(base_name) || ' ('
          AND pg_catalog.substr(item_row.name_key, pg_catalog.length(vault_name_key(base_name)) + 3)
              ~ '^[0-9]+\)$'))
      AND (nullif(item_input ->> 'archivedAt', '') IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM vault_items other WHERE other.vault_id = vault_row.id
        AND other.archived_at IS NULL AND other.name_key = item_row.name_key
        AND other.id <> item_row.id)) THEN
      candidate := item_row.name;
    ELSE
      candidate := base_name;
      suffix := 1;
      WHILE nullif(item_input ->> 'archivedAt', '') IS NULL
        AND EXISTS (SELECT 1 FROM vault_items other WHERE other.vault_id = vault_row.id
        AND other.archived_at IS NULL AND other.name_key = vault_name_key(candidate)
        AND other.id IS DISTINCT FROM item_row.id) LOOP
        suffix := suffix + 1;
        candidate := base_name || ' (' || suffix || ')';
      END LOOP;
    END IF;
    IF item_row.id IS NULL THEN
      INSERT INTO vault_items (account_id, vault_id, type, name, websites, provider_item_ref, provider_version, username_hint_encrypted,
        archived_at, category, provider_passkeys)
      VALUES (vault_row.account_id, vault_row.id, item_type, candidate,
        coalesce(ARRAY(SELECT pg_catalog.jsonb_array_elements_text(coalesce(item_input -> 'websites', '[]'::jsonb))), '{}'),
        item_input ->> 'providerItemRef', item_input ->> 'providerVersion', item_input ->> 'usernameHintEncrypted',
        nullif(item_input ->> 'archivedAt', '')::timestamptz, item_category, item_passkeys)
      RETURNING * INTO item_row;
    ELSE
      UPDATE vault_items SET type = item_type, category = item_category, name = candidate,
        websites = coalesce(ARRAY(SELECT pg_catalog.jsonb_array_elements_text(coalesce(item_input -> 'websites', '[]'::jsonb))), '{}'),
        provider_version = item_input ->> 'providerVersion',
        archived_at = CASE WHEN nullif(item_input ->> 'archivedAt', '') IS NULL THEN NULL
          ELSE coalesce(archived_at, (item_input ->> 'archivedAt')::timestamptz) END,
        username_hint_encrypted = item_input ->> 'usernameHintEncrypted',
        provider_passkeys = CASE WHEN item_input ? 'passkeys' THEN item_passkeys
          ELSE provider_passkeys END,
        generation = CASE WHEN provider_version IS DISTINCT FROM item_input ->> 'providerVersion'
          OR (item_input ? 'passkeys' AND provider_passkeys IS DISTINCT FROM item_passkeys)
          OR (archived_at IS NULL) <> (nullif(item_input ->> 'archivedAt', '') IS NULL)
          THEN generation + 1 ELSE generation END,
        updated_at = pg_catalog.now()
      WHERE id = item_row.id RETURNING * INTO item_row;
    END IF;
    -- Fields follow their provider field id, so a saved reference keeps
    -- reading the same field (see the header of this migration).
    previous_primary := item_row.primary_field_id;
    in_names := '{}';
    in_keys := '{}';
    in_refs := '{}';
    in_raw_refs := '{}';
    in_kinds := '{}';
    FOR field_input IN SELECT element FROM pg_catalog.jsonb_array_elements(coalesce(item_input -> 'fields', '[]'::jsonb)) element LOOP
      raw_name := field_input ->> 'name';
      field_name := opengeni_private.vault_sanitize_legacy_name(raw_name);
      -- Sanitizing cuts at 112 characters; trailing numbers stay whole. The
      -- adapters cut a long title at 120, maybe through a number of its own:
      -- what is left of that one goes.
      IF pg_catalog.length(raw_name) > 112 THEN
        IF pg_catalog.length(raw_name) >= 119 THEN
          raw_name := pg_catalog.regexp_replace(raw_name, '( \([0-9]*)? *( \([0-9]{1,5}\))$', '\2');
          raw_name := pg_catalog.regexp_replace(raw_name, ' \([0-9]*$', '');
        END IF;
        number_text := coalesce(pg_catalog.substring(raw_name, '(?: \([0-9]{1,5}\)){1,4}$'), '');
        field_name := pg_catalog.left(opengeni_private.vault_sanitize_legacy_name(
          pg_catalog.left(raw_name, pg_catalog.length(raw_name) - pg_catalog.length(number_text))),
          120 - pg_catalog.length(number_text)) || number_text;
      END IF;
      IF vault_name_key(field_name) = 'otp' THEN
        field_name := 'otp code';
      END IF;
      candidate := field_name;
      suffix := 1;
      WHILE vault_name_key(candidate) = ANY (in_keys) LOOP
        suffix := suffix + 1;
        candidate := pg_catalog.rtrim(pg_catalog.left(field_name, 120 - pg_catalog.length(' (' || suffix || ')')))
          || ' (' || suffix || ')';
      END LOOP;
      in_names := in_names || candidate;
      in_keys := in_keys || vault_name_key(candidate);
      in_refs := in_refs || CASE WHEN nullif(field_input ->> 'providerFieldRef', '') IS NOT NULL
          AND pg_catalog.array_position(in_refs, field_input ->> 'providerFieldRef') IS NULL
        THEN field_input ->> 'providerFieldRef' END;
      in_raw_refs := in_raw_refs || (field_input ->> 'providerFieldRef');
      in_kinds := in_kinds || CASE WHEN field_input ->> 'kind' IN ('text', 'concealed', 'totp', 'file')
        THEN field_input ->> 'kind' ELSE 'concealed' END;
    END LOOP;
    field_count := pg_catalog.cardinality(in_keys);
    SELECT coalesce(pg_catalog.array_agg(field.id ORDER BY field.position, field.id), '{}'),
      coalesce(pg_catalog.array_agg(field.name ORDER BY field.position, field.id), '{}'),
      coalesce(pg_catalog.array_agg(field.name_key ORDER BY field.position, field.id), '{}'),
      coalesce(pg_catalog.array_agg(field.provider_field_ref ORDER BY field.position, field.id), '{}')
    INTO ex_ids, ex_names, ex_keys, ex_refs
    FROM vault_item_fields field WHERE field.item_id = item_row.id;
    previous_totp := (SELECT field.id FROM vault_item_fields field
      WHERE field.item_id = item_row.id AND field.kind = 'totp'
      ORDER BY field.position, field.name_key LIMIT 1);
    in_bases := in_names;
    in_families := in_keys;
    in_stems := '{}';
    FOR i IN 1 .. field_count LOOP
      -- Names are compared without the numbers at their end. The length limit
      -- can cut anywhere in those, so parts of one and spaces go too.
      in_stems := in_stems || pg_catalog.regexp_replace(in_keys[i], '( +(\([0-9]*\)?)?)+$', '');
      -- "pin (3)" is a duplicate's number when "pin" and "pin (2)" are listed
      -- too, and otherwise part of the title.
      LOOP
        number_text := pg_catalog.substring(in_families[i], ' \(([1-9][0-9]{0,4})\)$');
        EXIT WHEN number_text IS NULL OR number_text::integer < 2 OR number_text::integer > field_count;
        family_key := pg_catalog.left(in_families[i], -(pg_catalog.length(number_text) + 3));
        EXIT WHEN NOT (family_key = ANY (in_keys)) OR EXISTS (
          SELECT 1 FROM pg_catalog.generate_series(2, number_text::integer - 1) AS lower_number
          WHERE NOT (family_key || ' (' || lower_number || ')' = ANY (in_keys)));
        in_families[i] := family_key;
        in_bases[i] := pg_catalog.left(in_bases[i], -(pg_catalog.length(number_text) + 3));
      END LOOP;
    END LOOP;
    ex_stems := ARRAY(SELECT pg_catalog.regexp_replace(mirrored.key, '( +(\([0-9]*\)?)?)+$', '')
      FROM pg_catalog.unnest(ex_keys) WITH ORDINALITY AS mirrored(key, ordinal)
      ORDER BY mirrored.ordinal);
    ex_taken := pg_catalog.array_fill(false, ARRAY[pg_catalog.cardinality(ex_ids)]);
    bound_ids := pg_catalog.array_fill(NULL::uuid, ARRAY[field_count]);
    final_names := pg_catalog.array_fill(NULL::text, ARRAY[field_count]);
    claimed := '{}';
    kept_families := '{}';
    -- 1. A mirrored field keeps its row by field id, and its name unless it
    --    was renamed (beyond a trailing number).
    FOR i IN 1 .. field_count LOOP
      CONTINUE WHEN in_refs[i] IS NULL;
      matched := NULL;
      FOR j IN 1 .. pg_catalog.cardinality(ex_ids) LOOP
        IF NOT ex_taken[j] AND ex_refs[j] = in_refs[i]
          AND (matched IS NULL OR (ex_keys[j] = in_keys[i] AND ex_keys[matched] <> in_keys[i])) THEN
          matched := j;
        END IF;
      END LOOP;
      CONTINUE WHEN matched IS NULL;
      ex_taken[matched] := true;
      bound_ids[i] := ex_ids[matched];
      IF ex_keys[matched] = in_keys[i] THEN
        final_names[i] := in_names[i];
      ELSIF ex_stems[matched] = in_stems[i] THEN
        final_names[i] := ex_names[matched];
      END IF;
      IF final_names[i] IS NOT NULL THEN
        claimed := claimed || ex_keys[matched];
        kept_families := kept_families || in_families[i];
      END IF;
    END LOOP;
    -- 2. A field without a usable id, or one mirrored before field ids were,
    --    keeps the row that has its name, or else (without a usable id) the
    --    first one left that differs only in trailing numbers.
    FOR pass IN 1 .. 2 LOOP
      FOR i IN 1 .. field_count LOOP
        CONTINUE WHEN bound_ids[i] IS NOT NULL OR (pass = 2 AND in_refs[i] IS NOT NULL);
        FOR j IN 1 .. pg_catalog.cardinality(ex_ids) LOOP
          IF NOT ex_taken[j] AND NOT (ex_keys[j] = ANY (claimed)) AND (CASE pass
              WHEN 1 THEN ex_keys[j] = in_keys[i] AND (in_refs[i] IS NULL OR ex_refs[j] IS NULL)
              ELSE ex_stems[j] = in_stems[i] AND (ex_refs[j] IS NULL OR ex_refs[j] = in_raw_refs[i]) END) THEN
            ex_taken[j] := true;
            bound_ids[i] := ex_ids[j];
            final_names[i] := CASE pass WHEN 1 THEN in_names[i] ELSE ex_names[j] END;
            claimed := claimed || ex_keys[j];
            kept_families := kept_families || in_families[i];
            EXIT;
          END IF;
        END LOOP;
      END LOOP;
    END LOOP;
    -- 3. Every other field takes its listed name: first titles that are no
    --    duplicate's, and numbers above all those mirrored, then the rest.
    --    When the name is taken, or others that share it were mirrored (a
    --    deleted field's name is not handed on), it takes one above the
    --    highest number in use among them.
    FOR i IN 1 .. field_count LOOP
      CONTINUE WHEN final_names[i] IS NOT NULL OR in_keys[i] = ANY (claimed)
        OR NOT (in_families[i] = ANY (kept_families));
      number_text := pg_catalog.substring(in_keys[i], ' \(([1-9][0-9]{0,4})\)$');
      CONTINUE WHEN number_text IS NULL
        OR in_keys[i] <> in_families[i] || ' (' || number_text || ')';
      kept_number := 1;
      FOR j IN 1 .. field_count LOOP
        IF bound_ids[j] IS NOT NULL AND final_names[j] IS NOT NULL AND in_families[j] = in_families[i]
          AND vault_name_key(final_names[j]) <> in_families[j] THEN
          kept_number := greatest(kept_number,
            pg_catalog.substring(vault_name_key(final_names[j]), ' \(([0-9]{1,5})\)$')::integer);
        END IF;
      END LOOP;
      IF number_text::integer > kept_number THEN
        final_names[i] := in_names[i];
        claimed := claimed || in_keys[i];
      END IF;
    END LOOP;
    FOR pass IN 1 .. 2 LOOP
      FOR i IN 1 .. field_count LOOP
        CONTINUE WHEN final_names[i] IS NOT NULL OR (pass = 1 AND (in_families[i] <> in_keys[i]
          OR in_families[i] = ANY (kept_families) OR in_keys[i] = ANY (claimed)));
        IF in_families[i] = ANY (kept_families) OR in_keys[i] = ANY (claimed) THEN
          next_number := 1;
          FOR j IN 1 .. field_count LOOP
            IF final_names[j] IS NOT NULL AND in_families[j] = in_families[i] THEN
              number_text := pg_catalog.substring(vault_name_key(final_names[j]), ' \(([0-9]{1,5})\)$');
              IF number_text IS NOT NULL AND vault_name_key(final_names[j]) <> in_families[j] THEN
                next_number := greatest(next_number, number_text::integer);
              END IF;
            END IF;
          END LOOP;
          LOOP
            next_number := next_number + 1;
            candidate := pg_catalog.rtrim(pg_catalog.left(in_bases[i], 120 - pg_catalog.length(' (' || next_number || ')')))
              || ' (' || next_number || ')';
            EXIT WHEN NOT (vault_name_key(candidate) = ANY (claimed));
          END LOOP;
          final_names[i] := candidate;
        ELSE
          final_names[i] := in_names[i];
        END IF;
        claimed := claimed || vault_name_key(final_names[i]);
      END LOOP;
    END LOOP;
    -- Rows of fields the provider no longer lists go first, and renamed rows
    -- step aside under a name no listed field can have (control characters
    -- are sanitized away), so no two rows ever hold one name.
    DELETE FROM vault_item_fields field WHERE field.item_id = item_row.id
      AND NOT (field.id = ANY (pg_catalog.array_remove(bound_ids, NULL)));
    UPDATE vault_item_fields field SET name = pg_catalog.chr(1) || field.id::text
    FROM ROWS FROM (pg_catalog.unnest(bound_ids), pg_catalog.unnest(final_names)) AS listed(id, name)
    WHERE field.id = listed.id AND field.item_id = item_row.id
      AND field.name_key <> vault_name_key(listed.name);
    FOR i IN 1 .. field_count LOOP
      IF bound_ids[i] IS NOT NULL THEN
        UPDATE vault_item_fields SET name = final_names[i], kind = in_kinds[i], position = i - 1,
          provider_field_ref = in_raw_refs[i], updated_at = pg_catalog.now()
        WHERE id = bound_ids[i];
      ELSE
        INSERT INTO vault_item_fields (account_id, item_id, name, kind, position, current_version, provider_field_ref)
        VALUES (item_row.account_id, item_row.id, final_names[i], in_kinds[i], i - 1, NULL, in_raw_refs[i]);
      END IF;
    END LOOP;
    default_field := CASE item_type WHEN 'login' THEN 'password' WHEN 'api_key' THEN 'value'
      WHEN 'note' THEN 'note' WHEN 'card' THEN 'number' WHEN 'ssh_key' THEN 'private key'
      WHEN 'identity' THEN NULL ELSE 'file' END;
    picked_primary := (SELECT field.id FROM vault_item_fields field WHERE field.item_id = item_row.id
      ORDER BY (field.provider_field_ref = item_input ->> 'primaryFieldRef') DESC NULLS LAST,
        (field.name_key = default_field) DESC NULLS LAST,
        (field.kind <> 'text') DESC, field.position
      LIMIT 1);
    -- The current primary field stays while it is as good a pick: it shares
    -- the picked field's name, or neither was picked for its name (nor, when
    -- the kinds differ, by the listing's `primaryFieldRef`).
    IF previous_primary IS DISTINCT FROM picked_primary AND EXISTS (
      SELECT 1 FROM vault_item_fields current_field, vault_item_fields picked,
        LATERAL (SELECT pg_catalog.regexp_replace(current_field.name_key, '( +(\([0-9]*\)?)?)+$', '') AS current_stem,
          pg_catalog.regexp_replace(picked.name_key, '( +(\([0-9]*\)?)?)+$', '') AS picked_stem) stems
      WHERE current_field.id = previous_primary AND current_field.item_id = item_row.id
        AND picked.id = picked_primary
        AND (((current_field.kind = 'totp') = (picked.kind = 'totp') AND stems.current_stem = stems.picked_stem)
          OR ((current_field.kind = picked.kind
              OR (current_field.kind <> 'text' AND picked.kind <> 'text'
                AND picked.provider_field_ref IS DISTINCT FROM item_input ->> 'primaryFieldRef')) AND NOT coalesce(stems.picked_stem = ANY (
            ARRAY['password', 'value', 'credential', 'note', default_field]), false)))) THEN
      picked_primary := previous_primary;
    END IF;
    UPDATE vault_items SET primary_field_id = picked_primary WHERE id = item_row.id;
    -- The one-time code is the item's first TOTP field by position, so the
    -- one that was first stays ahead of the others.
    first_totp := (SELECT field.id FROM vault_item_fields field
      WHERE field.item_id = item_row.id AND field.kind = 'totp'
      ORDER BY field.position, field.name_key LIMIT 1);
    IF previous_totp <> first_totp THEN
      UPDATE vault_item_fields field SET position = other.position
      FROM vault_item_fields other
      WHERE field.item_id = item_row.id AND field.kind = 'totp' AND other.kind = 'totp'
        AND ((field.id = previous_totp AND other.id = first_totp)
          OR (field.id = first_totp AND other.id = previous_totp))
        AND EXISTS (SELECT 1 FROM vault_item_fields kept
          WHERE kept.id = previous_totp AND kept.item_id = item_row.id AND kept.kind = 'totp');
    END IF;
  END LOOP;
  UPDATE vaults SET provider_content_version = p_content_version, last_synced_at = pg_catalog.now(),
    provider_cache_epoch = provider_cache_epoch + 1,
    sync_status = 'ok', sync_error_code = NULL, sync_error_message = NULL, rate_limited_until = NULL,
    updated_at = pg_catalog.now()
  WHERE id = vault_row.id;
  PERFORM opengeni_private.vault_audit(vault_row.account_id, (context ->> 'workspaceId')::uuid,
    context ->> 'subjectId', 'vault.provider.synced', 'vault', vault_row.id::text,
    pg_catalog.jsonb_build_object('vaultId', vault_row.id, 'items', pg_catalog.cardinality(kept_refs),
      'contentVersion', p_content_version));
  PERFORM opengeni_private.vault_capability_close();
END
$$;

-- The search path it always had, in this install's schema.
DO $field_names_search_path$
BEGIN
  EXECUTE pg_catalog.format('ALTER FUNCTION upsert_provider_vault_items(uuid, text, jsonb, jsonb) '
    'SET search_path = pg_catalog, %I, opengeni_private, pg_temp', pg_catalog.current_schema());
END $field_names_search_path$;
