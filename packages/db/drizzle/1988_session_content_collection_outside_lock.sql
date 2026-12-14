-- deployment-mode: rolling
-- The session content collector finds its candidates without holding the
-- session's content lock (docs/session-storage-lifecycle.md, "Collecting
-- unreferenced blobs").
--
-- collect_session_content_garbage_v1 (1359) took the session's content lock
-- exclusively and then, under it, expanded every digest every snapshot and
-- tool catalog of the session names and matched them against all its blobs.
-- On a long session that is millions of references and seconds of work, and
-- every blob writer and snapshot reader of the session waited for it, even
-- when nothing was left to delete.
--
-- Now the work is split in two:
--
-- 1. session_content_garbage_of_v1, without the lock, in one statement (one
--    snapshot): the unreferenced blobs older than the cutoff, up to the
--    batch, and the row version (xmin) of every snapshot and tool catalog row
--    of the session it judged them by.
-- 2. Only when there are candidates: the lock, exclusively and only if free,
--    then delete_session_content_garbage_v1 deletes the candidates that no
--    row changed since step 1 names. A row whose version is unchanged still
--    names exactly what step 1 read. A writer that referred to a candidate
--    after step 1 committed a new row version before the lock could be taken
--    (writers hold it shared until they commit), so its references are read
--    and those candidates stay. Rows that are new, updated, or whose version
--    can't be matched count as changed; mistaking a row as changed only keeps
--    a blob for a later pass.
--
-- Step 2 reads only the changed rows' references, so the lock is held for
-- about as long as the delete of one batch. A session with nothing to collect
-- never takes the lock and is recorded as collected.
--
-- Rolling: same signature, so owner and grants stay, and callers see the same
-- result. The two helpers are owner-only and granted to no one.
SET LOCAL lock_timeout = '5s';

DO $session_content_collection_outside_lock$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.session_content_garbage_of_v1(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz, p_limit integer,
      OUT candidates text[], OUT seen_snapshots jsonb, OUT seen_catalogs jsonb)
    LANGUAGE sql
    STABLE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
      WITH referenced AS (
        SELECT ref.digest
        FROM session_attempt_model_context_snapshots snapshot_row
        CROSS JOIN LATERAL (
          SELECT snapshot_row.content_refs->>'instructions'
          UNION ALL SELECT snapshot_row.content_refs->>'layers'
          UNION ALL SELECT snapshot_row.content_refs->>'tools'
          UNION ALL SELECT snapshot_row.content_refs->>'skills'
          UNION ALL SELECT jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(snapshot_row.content_refs->'body') = 'array'
              THEN snapshot_row.content_refs->'body' ELSE '[]'::jsonb END)
        ) AS ref(digest)
        WHERE snapshot_row.workspace_id = p_workspace_id
          AND snapshot_row.session_id = p_session_id
          AND snapshot_row.content_refs IS NOT NULL
        UNION
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(catalog_row.content_refs->'entries') = 'array'
            THEN catalog_row.content_refs->'entries' ELSE '[]'::jsonb END)
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.content_refs IS NOT NULL
      )
      SELECT
        ARRAY(
          SELECT blob.digest
          FROM session_content_blobs blob
          WHERE blob.workspace_id = p_workspace_id
            AND blob.session_id = p_session_id
            AND blob.created_at < p_before
            AND NOT EXISTS (SELECT 1 FROM referenced WHERE referenced.digest = blob.digest)
          LIMIT least(greatest(p_limit, 1), 10000)
        ),
        (SELECT coalesce(jsonb_object_agg(snapshot_row.attempt_id::text, snapshot_row.xmin::text),
            '{}'::jsonb)
          FROM session_attempt_model_context_snapshots snapshot_row
          WHERE snapshot_row.workspace_id = p_workspace_id
            AND snapshot_row.session_id = p_session_id),
        (SELECT coalesce(jsonb_object_agg(catalog_row.attempt_id::text, catalog_row.xmin::text),
            '{}'::jsonb)
          FROM session_attempt_tool_catalogs catalog_row
          WHERE catalog_row.workspace_id = p_workspace_id
            AND catalog_row.session_id = p_session_id)
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.delete_session_content_garbage_v1(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz, p_candidates text[],
      p_seen_snapshots jsonb, p_seen_catalogs jsonb)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_deleted integer;
    BEGIN
      -- The caller holds the session's content lock exclusively, so every
      -- writer that started after the candidates were chosen has committed.
      WITH changed AS (
        SELECT ref.digest
        FROM session_attempt_model_context_snapshots snapshot_row
        CROSS JOIN LATERAL (
          SELECT snapshot_row.content_refs->>'instructions'
          UNION ALL SELECT snapshot_row.content_refs->>'layers'
          UNION ALL SELECT snapshot_row.content_refs->>'tools'
          UNION ALL SELECT snapshot_row.content_refs->>'skills'
          UNION ALL SELECT jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(snapshot_row.content_refs->'body') = 'array'
              THEN snapshot_row.content_refs->'body' ELSE '[]'::jsonb END)
        ) AS ref(digest)
        WHERE snapshot_row.workspace_id = p_workspace_id
          AND snapshot_row.session_id = p_session_id
          AND snapshot_row.content_refs IS NOT NULL
          AND (p_seen_snapshots->>snapshot_row.attempt_id::text)
            IS DISTINCT FROM snapshot_row.xmin::text
        UNION
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(catalog_row.content_refs->'entries') = 'array'
            THEN catalog_row.content_refs->'entries' ELSE '[]'::jsonb END)
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.content_refs IS NOT NULL
          AND (p_seen_catalogs->>catalog_row.attempt_id::text)
            IS DISTINCT FROM catalog_row.xmin::text
      )
      DELETE FROM session_content_blobs blob
      WHERE blob.workspace_id = p_workspace_id
        AND blob.session_id = p_session_id
        AND blob.digest = ANY(p_candidates)
        AND blob.created_at < p_before
        AND NOT EXISTS (SELECT 1 FROM changed WHERE changed.digest = blob.digest);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      RETURN v_deleted;
    END
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.collect_session_content_garbage_v1(
      p_workspace_id uuid, p_session_id uuid, p_limit integer)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_batch integer := least(greatest(p_limit, 1), 10000);
      v_before timestamptz := pg_catalog.now() - interval '10 minutes';
      v_found record;
      v_count integer;
      v_deleted integer := 0;
    BEGIN
      IF p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id() THEN
        RETURN 0;
      END IF;
      PERFORM 1 FROM sessions live
      WHERE live.workspace_id = p_workspace_id AND live.id = p_session_id
        AND live.account_id = opengeni_private.current_account_id()
        AND live.content_archive_state IS NULL;
      IF NOT FOUND THEN
        RETURN 0;
      END IF;
      -- Without the lock: writers and readers keep working meanwhile.
      SELECT * INTO v_found
      FROM opengeni_private.session_content_garbage_of_v1(
        p_workspace_id, p_session_id, v_before, v_batch);
      v_count := coalesce(cardinality(v_found.candidates), 0);
      IF v_count > 0 THEN
        -- Writers and readers hold this lock shared for their whole transaction.
        IF NOT pg_try_advisory_xact_lock(
            hashtextextended('session-content-blobs:' || p_session_id::text, 0)) THEN
          RETURN 0;
        END IF;
        v_deleted := opengeni_private.delete_session_content_garbage_v1(
          p_workspace_id, p_session_id, v_before, v_found.candidates,
          v_found.seen_snapshots, v_found.seen_catalogs);
      END IF;
      -- Every blob older than the cutoff that was unreferenced fit in this
      -- batch: the ones not deleted are referenced again.
      IF v_count < v_batch THEN
        INSERT INTO opengeni_private.session_content_collections AS collection
          (data_schema, session_id, workspace_id, collected_before)
        VALUES (%1$L, p_session_id, p_workspace_id, v_before)
        ON CONFLICT (data_schema, session_id) DO UPDATE
          SET collected_before = greatest(collection.collected_before, EXCLUDED.collected_before),
            updated_at = pg_catalog.now();
      END IF;
      RETURN v_deleted;
    END
    $body$
  $definition$, data_schema);
END
$session_content_collection_outside_lock$;

REVOKE ALL ON FUNCTION opengeni_private.session_content_garbage_of_v1(uuid, uuid, timestamptz, integer)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.delete_session_content_garbage_v1(
  uuid, uuid, timestamptz, text[], jsonb, jsonb) FROM PUBLIC;
