-- deployment-mode: rolling
-- The session content collector's work under the content lock no longer grows
-- with its candidates times the session's blobs, or with transactions it has
-- nothing to do with (docs/session-storage-lifecycle.md, "Collecting
-- unreferenced blobs").
--
-- Under the lock, delete_session_content_garbage_v2 (2117) did two things whose
-- cost the planner and the rest of the server decided:
--
-- - It looked up each candidate in a lateral subquery. Planned for a session it
--   believes small, that can be a scan of all the session's blobs per
--   candidate: hundreds of milliseconds for a few thousand blobs, while every
--   writer and reader of the session waits.
-- - It re-read what every snapshot and tool catalog row written since the
--   oldest transaction running when the candidates were chosen names. Any
--   write transaction left open on the server, in any database, makes that
--   every row written since it began.
--
-- Now the choosing statement (session_content_garbage_since_v2, the same rule
-- as since_v1) also returns where each candidate is stored, and the place and
-- writing transaction of each of the session's snapshot and catalog rows it
-- read. Under the lock, delete_session_content_garbage_v3 reads what the other
-- rows name, once. Every row committed after the choice is one of them: a
-- version stored where the choice read an older one was written by another
-- transaction. Neither part would do alone: a place can be given again once
-- its row is pruned, and a frozen row keeps its old transaction id, which a
-- transaction 2^32 ids later gets once more. They are compared before anything
-- else is checked on a row, so a row the choice read costs its index entry and
-- header. An unrelated open transaction writes no row of the session, so it
-- adds nothing. Then delete_session_content_rows_v1 deletes the remaining
-- candidates by their stored rows, in one statement, checking workspace,
-- session, age and that the row still holds the digest chosen there. It may
-- only read by place, so it reads the candidates' rows and no others, whatever
-- the statistics say and whatever row security adds to the statement.
--
-- What is deleted does not change: the candidates are the same, a candidate is
-- deleted only when its row still has the digest, session, workspace and age
-- it was chosen by, and every row committed after the choice protects what it
-- names. Blobs are never updated and the pass holds ACCESS SHARE on the three
-- tables from the choice on, so no row moves; a candidate deleted meanwhile
-- has nothing deleted for it.
--
-- Rolling: new helpers only the collector calls, and the collector keeps its
-- signature, owner and grants, so the previous release uses it unchanged. The
-- 2117 helpers stay, so the collector of 2117 can be restored as it was.

DO $session_content_collection_bounded_delete$
DECLARE
  data_schema text := current_schema();
BEGIN
  -- since_v1 (2117), which also returns each candidate's row and the
  -- rows of the session's snapshots and catalogs it read.
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.session_content_garbage_since_v2(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz, p_limit integer,
      p_since timestamptz, p_rows_from bigint, p_blobs_from bigint,
      OUT candidates text[], OUT candidate_rows tid[], OUT snapshot_rows text[],
      OUT catalog_rows text[])
    LANGUAGE sql
    STABLE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
      -- Rows and blobs this statement sees all have ids below next_xid, so a
      -- 32-bit xmin is that many ids behind it.
      -- Read as a scalar, so a scan drops the rows judged before by their id,
      -- before anything reads what they name.
      WITH horizon AS MATERIALIZED (
        SELECT pg_snapshot_xmin(pg_current_snapshot())::text::bigint AS oldest_xid,
          pg_snapshot_xmax(pg_current_snapshot())::text::bigint AS next_xid
      ), catalog_set AS MATERIALIZED (
        -- One catalog per distinct entry list: rows with the same key name
        -- the same digests, so the others are not detoasted or expanded.
        SELECT DISTINCT ON (catalog_row.entry_set_digest) catalog_row.attempt_id
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.entry_set_digest IS NOT NULL
          AND (p_rows_from IS NULL
            OR (((SELECT next_xid FROM horizon) - catalog_row.xmin::text::bigint) & 4294967295)
              <= (SELECT next_xid FROM horizon) - p_rows_from)
        ORDER BY catalog_row.entry_set_digest, catalog_row.attempt_id
      ), referenced AS (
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
          AND (p_rows_from IS NULL
            OR (((SELECT next_xid FROM horizon) - snapshot_row.xmin::text::bigint) & 4294967295)
              <= (SELECT next_xid FROM horizon) - p_rows_from)
        UNION
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(catalog_row.content_refs->'entries') = 'array'
            THEN catalog_row.content_refs->'entries' ELSE '[]'::jsonb END)
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.content_refs IS NOT NULL
          AND (p_rows_from IS NULL
            OR (((SELECT next_xid FROM horizon) - catalog_row.xmin::text::bigint) & 4294967295)
              <= (SELECT next_xid FROM horizon) - p_rows_from)
          AND (catalog_row.entry_set_digest IS NULL
            OR catalog_row.attempt_id IN (SELECT catalog_set.attempt_id FROM catalog_set))
      ), chosen AS MATERIALIZED (
        SELECT blob.digest, blob.row_id
        FROM (
          -- Through session_content_blobs_session_created_idx whatever the
          -- planner knows: the workspace is checked on the rows it finds,
          -- so the primary key can't be read for the whole session instead.
          SELECT written.workspace_id, written.digest, written.ctid AS row_id,
            written.xmin::text::bigint AS row_xid
          FROM session_content_blobs written
          WHERE written.session_id = p_session_id
            AND written.created_at >= coalesce(p_since, '-infinity'::timestamptz)
            AND written.created_at < p_before
          OFFSET 0
        ) blob
        WHERE blob.workspace_id = p_workspace_id
          AND (p_blobs_from IS NULL
            OR (((SELECT next_xid FROM horizon) - blob.row_xid) & 4294967295)
              <= (SELECT next_xid FROM horizon) - p_blobs_from)
          AND NOT EXISTS (SELECT 1 FROM referenced WHERE referenced.digest = blob.digest)
        LIMIT least(greatest(p_limit, 1), 10000)
      )
      SELECT
        -- Digests are unique in a session, so both lists are in the same order.
        coalesce((SELECT array_agg(chosen.digest ORDER BY chosen.digest) FROM chosen), '{}'),
        coalesce((SELECT array_agg(chosen.row_id ORDER BY chosen.digest) FROM chosen), '{}'),
        -- Every snapshot and tool catalog row of the session this statement
        -- read, whether or not it judged what the row names: its place and the
        -- transaction that wrote it.
        coalesce((SELECT array_agg(snapshot_row.ctid::text || '/' || snapshot_row.xmin::text)
          FROM session_attempt_model_context_snapshots snapshot_row
          WHERE snapshot_row.workspace_id = p_workspace_id
            AND snapshot_row.session_id = p_session_id), '{}'),
        coalesce((SELECT array_agg(catalog_row.ctid::text || '/' || catalog_row.xmin::text)
          FROM session_attempt_tool_catalogs catalog_row
          WHERE catalog_row.workspace_id = p_workspace_id
            AND catalog_row.session_id = p_session_id), '{}')
    $body$
  $definition$, data_schema);

  -- Every other way to read the table is off, so the planner can only read the
  -- given rows by their places. Left to choose, it can read all the blobs of the
  -- session, or through the row security policy of the workspace, when its
  -- statistics are older than most of them.
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.delete_session_content_rows_v1(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz,
      p_rows tid[], p_chosen jsonb)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SET search_path = pg_catalog, %1$I, pg_temp
    SET enable_seqscan = off
    SET enable_indexscan = off
    SET enable_bitmapscan = off
    SET enable_tidscan = on
    AS $body$
    DECLARE
      v_deleted integer;
    BEGIN
      -- A row is deleted only while it is the blob chosen there: same digest,
      -- session, workspace and age.
      DELETE FROM session_content_blobs blob
      WHERE blob.ctid = ANY(p_rows)
        AND blob.workspace_id = p_workspace_id
        AND blob.session_id = p_session_id
        AND blob.created_at < p_before
        AND p_chosen->>blob.digest = blob.ctid::text;
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      RETURN v_deleted;
    END
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.delete_session_content_garbage_v3(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz,
      p_candidates text[], p_candidate_rows tid[], p_snapshot_rows text[],
      p_catalog_rows text[])
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_named jsonb;
      v_rows tid[];
      v_chosen jsonb;
    BEGIN
      IF cardinality(p_candidates) IS DISTINCT FROM cardinality(p_candidate_rows) THEN
        RAISE EXCEPTION 'each candidate needs its row';
      END IF;
      -- Compared with NULL, no row would be read and nothing would protect a blob.
      IF p_snapshot_rows IS NULL OR p_catalog_rows IS NULL THEN
        RAISE EXCEPTION 'the rows the choice read are needed';
      END IF;
      -- The caller holds the session's content lock exclusively, so every
      -- writer that named a blob after the candidates were chosen has
      -- committed, in a row the choice did not read: only such rows can name
      -- a candidate. Planned with the rows read known, so they are hashed and
      -- compared first on every row.
      EXECUTE $named$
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
        WHERE snapshot_row.workspace_id = $1
          AND snapshot_row.session_id = $2
          AND snapshot_row.content_refs IS NOT NULL
          AND NOT (snapshot_row.ctid::text || '/' || snapshot_row.xmin::text) = ANY($3)
        UNION ALL
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(catalog_row.content_refs->'entries') = 'array'
            THEN catalog_row.content_refs->'entries' ELSE '[]'::jsonb END)
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = $1
          AND catalog_row.session_id = $2
          AND catalog_row.content_refs IS NOT NULL
          AND NOT (catalog_row.ctid::text || '/' || catalog_row.xmin::text) = ANY($4)
      )
      SELECT coalesce(jsonb_object_agg(changed.digest, true), '{}'::jsonb)
      FROM changed
      WHERE changed.digest IS NOT NULL
      $named$ INTO v_named
      USING p_workspace_id, p_session_id, p_snapshot_rows, p_catalog_rows;

      -- The candidates nothing names now, and the row each was chosen from.
      SELECT coalesce(array_agg(candidate.row_id), '{}'),
        coalesce(jsonb_object_agg(candidate.digest, candidate.row_id::text), '{}'::jsonb)
      INTO v_rows, v_chosen
      FROM unnest(p_candidates, p_candidate_rows) AS candidate(digest, row_id)
      WHERE NOT v_named ? candidate.digest;
      IF cardinality(v_rows) = 0 THEN
        RETURN 0;
      END IF;
      RETURN opengeni_private.delete_session_content_rows_v1(
        p_workspace_id, p_session_id, p_before, v_rows, v_chosen);
    END
    $body$
  $definition$, data_schema);

  -- The collector of 2117, which calls the two helpers above.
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
      v_known record;
      v_blobs_file oid;
      v_snapshot pg_snapshot;
      v_horizon jsonb;
      v_since timestamptz;
      v_from jsonb;
      v_kept jsonb := '[]'::jsonb;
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

      -- Held to the end, so the table is not rewritten during the pass.
      LOCK TABLE session_content_blobs IN ACCESS SHARE MODE;
      v_blobs_file := pg_relation_filenode('session_content_blobs'::regclass);
      v_snapshot := pg_current_snapshot();
      -- Read after the snapshot was taken, so whatever starts later than this
      -- time is past its xmax.
      v_horizon := jsonb_build_object('at', clock_timestamp(),
        'xmin', pg_snapshot_xmin(v_snapshot)::text::bigint,
        'xmax', pg_snapshot_xmax(v_snapshot)::text::bigint);

      SELECT collection.collected_before, collection.horizons, collection.complete_at
      INTO v_known
      FROM opengeni_private.session_content_collections collection
      WHERE collection.data_schema = %1$L AND collection.session_id = p_session_id
        AND collection.xmin::text::bigint
          = (collection.written_by::text::bigint & 4294967295)
        AND collection.blobs_file = v_blobs_file;
      IF FOUND THEN
        v_kept := v_known.horizons;
        -- How far back a blob can have lost its last reference since the last
        -- pass: the start of the oldest attempt whose row changed. A minute
        -- covers the application's clock; being wrong only leaves a blob.
        SELECT least(v_known.collected_before, min(changed.created_at) - interval '1 minute')
        INTO v_since
        FROM (
          SELECT snapshot_row.created_at, snapshot_row.xmin AS row_xid
          FROM session_attempt_model_context_snapshots snapshot_row
          WHERE snapshot_row.workspace_id = p_workspace_id
            AND snapshot_row.session_id = p_session_id
          UNION ALL
          SELECT catalog_row.created_at, catalog_row.xmin
          FROM session_attempt_tool_catalogs catalog_row
          WHERE catalog_row.workspace_id = p_workspace_id
            AND catalog_row.session_id = p_session_id
        ) changed
        WHERE ((pg_snapshot_xmax(pg_current_snapshot())::text::bigint
              - changed.row_xid::text::bigint) & 4294967295)
          <= pg_snapshot_xmax(pg_current_snapshot())::text::bigint
            - (v_kept->-1->>'xmin')::bigint;
        SELECT horizon.value INTO v_from
        FROM jsonb_array_elements(v_kept) AS horizon(value)
        WHERE (horizon.value->>'at')::timestamptz <= v_since
          AND v_known.complete_at > pg_catalog.now() - interval '7 days'
        ORDER BY (horizon.value->>'at')::timestamptz DESC
        LIMIT 1;
      END IF;

      -- Without the lock: writers and readers keep working meanwhile.
      SELECT * INTO v_found
      FROM opengeni_private.session_content_garbage_since_v2(
        p_workspace_id, p_session_id, v_before, v_batch,
        CASE WHEN v_from IS NOT NULL THEN v_since END,
        (v_from->>'xmin')::bigint, (v_from->>'xmax')::bigint);
      v_count := cardinality(v_found.candidates);
      IF v_count > 0 THEN
        -- Writers and readers hold this lock shared for their whole transaction.
        IF NOT pg_try_advisory_xact_lock(
            hashtextextended('session-content-blobs:' || p_session_id::text, 0)) THEN
          RETURN 0;
        END IF;
        v_deleted := opengeni_private.delete_session_content_garbage_v3(
          p_workspace_id, p_session_id, v_before, v_found.candidates, v_found.candidate_rows,
          v_found.snapshot_rows, v_found.catalog_rows);
      END IF;
      -- Every blob this pass judged unreferenced fit in this batch: the ones
      -- not deleted are referenced again.
      IF v_count < v_batch THEN
        -- Older horizons than the one used are not needed again. Of the rest
        -- keep the oldest and the newest: a missing one only makes a later
        -- pass read further back.
        SELECT coalesce(jsonb_agg(kept.value ORDER BY kept.place), '[]'::jsonb) INTO v_kept
        FROM (
          SELECT horizon.value, horizon.place,
            row_number() OVER (ORDER BY horizon.place) AS from_oldest,
            row_number() OVER (ORDER BY horizon.place DESC) AS from_newest
          FROM jsonb_array_elements(v_kept) WITH ORDINALITY AS horizon(value, place)
          WHERE v_from IS NULL
            OR (horizon.value->>'at')::timestamptz >= (v_from->>'at')::timestamptz
        ) kept
        WHERE kept.from_oldest = 1 OR kept.from_newest <= 14;
        INSERT INTO opengeni_private.session_content_collections AS collection
          (data_schema, session_id, workspace_id, collected_before, horizons, complete_at,
            written_by, blobs_file)
        VALUES (%1$L, p_session_id, p_workspace_id, v_before, v_kept || v_horizon,
          CASE WHEN v_from IS NULL THEN pg_catalog.now() ELSE v_known.complete_at END,
          pg_current_xact_id(), v_blobs_file)
        ON CONFLICT (data_schema, session_id) DO UPDATE
          SET collected_before = greatest(collection.collected_before, EXCLUDED.collected_before),
            horizons = EXCLUDED.horizons,
            complete_at = EXCLUDED.complete_at,
            written_by = EXCLUDED.written_by,
            blobs_file = EXCLUDED.blobs_file,
            updated_at = pg_catalog.now();
      END IF;
      RETURN v_deleted;
    END
    $body$
  $definition$, data_schema);
END
$session_content_collection_bounded_delete$;

REVOKE ALL ON FUNCTION opengeni_private.session_content_garbage_since_v2(
  uuid, uuid, timestamptz, integer, timestamptz, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.delete_session_content_garbage_v3(
  uuid, uuid, timestamptz, text[], tid[], text[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.delete_session_content_rows_v1(
  uuid, uuid, timestamptz, tid[], jsonb) FROM PUBLIC;
