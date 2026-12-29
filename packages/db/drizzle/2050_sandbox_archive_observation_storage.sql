-- deployment-mode: rolling
-- The workspace archive observing definer (2036) also says how many bytes
-- each class of key holds and, for the keys it finds unreferenced, why
-- nothing names their sandbox group any more
-- (docs/workspace-archive-storage.md, "Retiring unreferenced archives"). It is
-- replaced in place, with the same signature, owner and grants (it stays
-- withheld from the runtime), and the same decisions: which keys are
-- referenced, busy, of an unknown account, too young or unreferenced is
-- unchanged, and so are the ledger writes. Its result gains the bytes of each
-- class and one entry per unreferenced sandbox group with the group's objects,
-- bytes and cause:
-- * superseded: a lease row of the group exists (older revisions);
-- * deleted_chat: no lease row, and the group's chats were deleted
--   (retired_session_sandbox_groups, recorded since 1884);
-- * archived_chat: no lease row, and every chat naming the group is archived
--   (the archived-chat sweep forgot the cold sandbox);
-- * live_chat: no lease row, and a chat naming the group is not archived (a
--   chat restored after its sandbox was forgotten);
-- * no_chat: nothing names the group (deleted before 1884 recorded it).
-- The causes are read while the maintenance claim still shows every chat of
-- the workspace. The sandbox reaper turns these into storage gauges, and the
-- dry run reports them without reading the private ledger. Earlier releases
-- read only the count fields they know.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

DO $sandbox_archive_retirement_observe_v1$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.observe_sandbox_archive_objects_v1(
      p_objects jsonb, p_min_age_ms bigint)
    RETURNS jsonb
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE
      canonical constant text :=
        '^sandbox-archives/v1/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}/wa1:[0-9]{13}:[0-9a-f]{64}'
        || '(\.[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\.tar$';
      uuid_text constant text :=
        '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
      v_account uuid := opengeni_private.current_account_id();
      v_workspace uuid := opengeni_private.current_workspace_id();
      v_now timestamptz := pg_catalog.now();
      -- Never below six hours, whatever the caller passes.
      v_cutoff timestamptz;
      v_claim uuid;
      v_listed integer := 0;
      v_valid integer := 0;
      v_too_young integer := 0;
      v_too_young_bytes bigint := 0;
      v_keys text[];
      v_bytes bigint[];
      v_modified timestamptz[];
      v_referenced text[];
      v_busy text[];
      v_foreign text[] := '{}'::text[];
      v_quarantined integer := 0;
      v_refreshed integer := 0;
      v_released integer := 0;
      v_while_deleting integer := 0;
      v_class_bytes jsonb := '{}'::jsonb;
      v_groups jsonb := '[]'::jsonb;
    BEGIN
      IF v_account IS NULL OR v_workspace IS NULL
        OR pg_catalog.jsonb_typeof(p_objects) IS DISTINCT FROM 'array' THEN
        RETURN '{}'::jsonb;
      END IF;
      v_cutoff := v_now - pg_catalog.make_interval(
        secs => greatest(coalesce(p_min_age_ms, 0), 21600000) / 1000.0);

      v_listed := pg_catalog.jsonb_array_length(p_objects);
      -- Canonical keys of this workspace only (the key's own account and
      -- workspace must be the caller's scope), one entry per key.
      SELECT pg_catalog.count(*),
        coalesce(pg_catalog.sum(valid.bytes) FILTER (WHERE valid.last_modified > v_cutoff), 0),
        coalesce(pg_catalog.array_agg(valid.key ORDER BY valid.key)
          FILTER (WHERE valid.last_modified <= v_cutoff), '{}'::text[]),
        coalesce(pg_catalog.array_agg(valid.bytes ORDER BY valid.key)
          FILTER (WHERE valid.last_modified <= v_cutoff), '{}'::bigint[]),
        coalesce(pg_catalog.array_agg(valid.last_modified ORDER BY valid.key)
          FILTER (WHERE valid.last_modified <= v_cutoff), '{}'::timestamptz[])
      INTO v_valid, v_too_young_bytes, v_keys, v_bytes, v_modified
      FROM (
        SELECT DISTINCT ON (listed.key) listed.key, listed.bytes, listed.last_modified
        FROM pg_catalog.jsonb_to_recordset(p_objects)
          AS listed(key text, bytes bigint, last_modified timestamptz)
        WHERE listed.key ~* canonical
          AND pg_catalog.split_part(listed.key, '/', 3) = v_account::text
          AND pg_catalog.split_part(listed.key, '/', 4) = v_workspace::text
          AND pg_catalog.split_part(listed.key, '/', 5) ~ uuid_text
          AND listed.bytes IS NOT NULL AND listed.bytes >= 0
          AND listed.last_modified IS NOT NULL
        ORDER BY listed.key, listed.last_modified DESC
      ) valid;
      v_too_young := v_valid - cardinality(v_keys);

      IF cardinality(v_keys) > 0 THEN
        v_claim := opengeni_private.maintenance_claim_open('sandbox_archive_retirement');
        SELECT
          coalesce(pg_catalog.array_agg(found.object_key)
            FILTER (WHERE found.blocker = 'referenced'), '{}'::text[]),
          coalesce(pg_catalog.array_agg(found.object_key)
            FILTER (WHERE found.blocker = 'busy'), '{}'::text[]),
          coalesce(pg_catalog.array_agg(found.object_key)
            FILTER (WHERE found.blocker = 'foreign'), '{}'::text[])
        INTO v_referenced, v_busy, v_foreign
        FROM opengeni_private.sandbox_archive_retirement_blockers_v1(
          v_account, v_workspace, v_keys) found;

        -- Bytes of each class, and the unreferenced keys' groups with why
        -- nothing names them, read while the claim still shows every chat.
        SELECT pg_catalog.jsonb_build_object(
            'referencedBytes', coalesce(pg_catalog.sum(observed.bytes)
              FILTER (WHERE observed.object_key = ANY(v_referenced)), 0),
            'busyBytes', coalesce(pg_catalog.sum(observed.bytes)
              FILTER (WHERE observed.object_key = ANY(v_busy)), 0),
            'foreignBytes', coalesce(pg_catalog.sum(observed.bytes)
              FILTER (WHERE observed.object_key = ANY(v_foreign)), 0),
            'unreferencedBytes', coalesce(pg_catalog.sum(observed.bytes)
              FILTER (WHERE NOT (observed.object_key = ANY(v_referenced))
                AND NOT (observed.object_key = ANY(v_busy))
                AND NOT (observed.object_key = ANY(v_foreign))), 0))
        INTO v_class_bytes
        FROM unnest(v_keys, v_bytes) AS observed(object_key, bytes);

        SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'sandboxGroupId', grouped.sandbox_group_id,
            'objects', grouped.objects,
            'bytes', grouped.bytes,
            'cause', CASE
              WHEN EXISTS (
                SELECT 1 FROM sandbox_leases lease
                WHERE lease.account_id = v_account
                  AND lease.workspace_id = v_workspace
                  AND lease.sandbox_group_id = grouped.sandbox_group_id) THEN 'superseded'
              WHEN EXISTS (
                SELECT 1 FROM retired_session_sandbox_groups retired
                WHERE retired.workspace_id = v_workspace
                  AND retired.sandbox_group_id = grouped.sandbox_group_id) THEN 'deleted_chat'
              WHEN EXISTS (
                SELECT 1 FROM sessions chat
                WHERE chat.workspace_id = v_workspace
                  AND chat.sandbox_group_id = grouped.sandbox_group_id
                  AND chat.archived_at IS NULL
                  AND chat.content_archive_state IS NULL) THEN 'live_chat'
              WHEN EXISTS (
                SELECT 1 FROM sessions chat
                WHERE chat.workspace_id = v_workspace
                  AND chat.sandbox_group_id = grouped.sandbox_group_id) THEN 'archived_chat'
              ELSE 'no_chat' END)
            ORDER BY grouped.sandbox_group_id), '[]'::jsonb)
        INTO v_groups
        FROM (
          SELECT (pg_catalog.split_part(observed.object_key, '/', 5))::uuid AS sandbox_group_id,
            pg_catalog.count(*) AS objects, pg_catalog.sum(observed.bytes) AS bytes
          FROM unnest(v_keys, v_bytes) AS observed(object_key, bytes)
          WHERE NOT (observed.object_key = ANY(v_referenced))
            AND NOT (observed.object_key = ANY(v_busy))
            AND NOT (observed.object_key = ANY(v_foreign))
          GROUP BY 1
        ) grouped;

        IF v_claim IS NOT NULL THEN
          DELETE FROM opengeni_private.maintenance_claim_capabilities claim
          WHERE claim.id = v_claim;
        END IF;

        -- A key referenced again: its quarantine ends (a safety signal; it
        -- should not happen). A row being deleted is only counted.
        SELECT pg_catalog.count(*) INTO v_while_deleting
        FROM opengeni_private.sandbox_archive_retirements retirement
        WHERE retirement.data_schema = %1$L
          AND retirement.object_key = ANY(v_referenced)
          AND retirement.state = 'deleting';
        DELETE FROM opengeni_private.sandbox_archive_retirements retirement
        WHERE retirement.data_schema = %1$L
          AND retirement.object_key = ANY(v_referenced)
          AND retirement.state <> 'deleting';
        GET DIAGNOSTICS v_released = ROW_COUNT;

        WITH upserted AS (
          INSERT INTO opengeni_private.sandbox_archive_retirements AS retirement (
            data_schema, object_key, account_id, workspace_id, sandbox_group_id, bytes,
            object_last_modified, first_unreferenced_at, last_seen_unreferenced_at, state)
          SELECT %1$L, observed.object_key, v_account, v_workspace,
            (pg_catalog.split_part(observed.object_key, '/', 5))::uuid, observed.bytes,
            observed.last_modified, v_now, v_now, 'quarantined'
          FROM unnest(v_keys, v_bytes, v_modified)
            AS observed(object_key, bytes, last_modified)
          WHERE NOT (observed.object_key = ANY(v_referenced))
            AND NOT (observed.object_key = ANY(v_busy))
            AND NOT (observed.object_key = ANY(v_foreign))
          ON CONFLICT (data_schema, object_key) DO UPDATE SET
            last_seen_unreferenced_at = EXCLUDED.last_seen_unreferenced_at,
            bytes = EXCLUDED.bytes,
            object_last_modified = EXCLUDED.object_last_modified,
            -- A listed object whose row says deleted, or one written again
            -- under the same key, starts a fresh quarantine.
            first_unreferenced_at = CASE
              WHEN retirement.state = 'deleted'
                OR (retirement.state <> 'deleting'
                  AND retirement.object_last_modified IS DISTINCT FROM EXCLUDED.object_last_modified)
              THEN EXCLUDED.first_unreferenced_at
              ELSE retirement.first_unreferenced_at END,
            state = CASE WHEN retirement.state = 'deleted' THEN 'quarantined'
              ELSE retirement.state END,
            deleted_at = CASE WHEN retirement.state = 'deleted' THEN NULL
              ELSE retirement.deleted_at END,
            updated_at = EXCLUDED.last_seen_unreferenced_at
          RETURNING (retirement.xmax = 0) AS inserted
        )
        SELECT pg_catalog.count(*) FILTER (WHERE inserted),
          pg_catalog.count(*) FILTER (WHERE NOT inserted)
        INTO v_quarantined, v_refreshed
        FROM upserted;
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'listed', v_listed,
        -- Non-canonical keys, keys of another scope and keys of an account
        -- this database does not have.
        'ignored', v_listed - v_valid + cardinality(v_foreign),
        'tooYoung', v_too_young,
        'referenced', coalesce(cardinality(v_referenced), 0),
        'busy', coalesce(cardinality(v_busy), 0),
        'quarantined', v_quarantined,
        'refreshed', v_refreshed,
        'released', v_released,
        'referencedWhileDeleting', v_while_deleting,
        'tooYoungBytes', v_too_young_bytes,
        'referencedBytes', coalesce((v_class_bytes ->> 'referencedBytes')::bigint, 0),
        'busyBytes', coalesce((v_class_bytes ->> 'busyBytes')::bigint, 0),
        'foreignBytes', coalesce((v_class_bytes ->> 'foreignBytes')::bigint, 0),
        'unreferencedBytes', coalesce((v_class_bytes ->> 'unreferencedBytes')::bigint, 0),
        'unreferencedGroups', v_groups);
    END
    $body$
  $definition$, data_schema);
END
$sandbox_archive_retirement_observe_v1$;
