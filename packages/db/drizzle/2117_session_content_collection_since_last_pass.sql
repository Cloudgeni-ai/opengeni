-- deployment-mode: rolling
-- contract-step: the two dropped routines are owner-only helpers. Only collect_session_content_garbage_v1 calls them, and this migration replaces it in the same transaction with the same signature, owner and grants.
-- The session content collector reads only what changed since its earlier
-- passes (docs/session-storage-lifecycle.md, "Collecting unreferenced blobs").
--
-- Every ten minutes of activity it expanded every digest every snapshot and
-- tool catalog of the session names and matched them against all the session's
-- blobs. Almost all of both was judged before: an ended attempt's rows never
-- change again, and what they name is not collected.
--
-- A pass now records the database's transaction horizon at which it ran. A
-- later pass picks a recorded horizon and judges only blobs written after it,
-- against only the rows written since. That is enough:
--
-- - A blob whose transaction id is at or past the horizon's xmax was not
--   committed when the horizon was taken.
-- - A row can only name a blob its transaction wrote or saw committed, so
--   every row naming such a blob committed after the horizon too, and has a
--   transaction id at or past the horizon's xmin. (A subtransaction's id is
--   greater than its parent's, which was still running.)
--
-- Deletion therefore never depends on a clock. Timestamps only choose how far
-- back to look: to the last collected point, and to the start of every attempt
-- whose row changed since the last pass. Only a changed row can have stopped
-- naming a blob, and almost always one written during its attempt: what it
-- named from before, an earlier attempt's row still names. Without a recorded
-- horizon that old, a pass judges everything as before. It also does once a
-- week, for the few blobs this rule or a wrong clock left behind; discovery
-- lists a quiet session for that once more.
--
-- Transaction ids mean nothing in another database cluster. The record names
-- the transaction that wrote it, so a dumped and restored record doesn't match
-- its own row version and the next pass judges everything.
--
-- A blob keeps its transaction id until its table is rewritten (pg_repack, an
-- ALTER TABLE that rewrites) or its row is updated. The record therefore also
-- names the table's file: after a rewrite the next pass judges everything.
-- Nothing updates a blob. Whoever changes or inserts blobs by hand deletes the
-- session's row in session_content_collections afterwards.
--
-- The delete under the content lock works as since 1988: rows written since
-- the candidates were chosen are read again, now found by the same horizon
-- instead of a list of every row's version.
--
-- Rolling: nullable columns on an owner-only table, and the collector keeps
-- its signature, owner and grants, so the previous release uses it unchanged.

ALTER TABLE opengeni_private.session_content_collections
  -- Horizons of earlier passes, oldest first: {"at", "xmin", "xmax"}.
  ADD COLUMN IF NOT EXISTS horizons jsonb,
  -- When a pass last judged every blob against every row.
  ADD COLUMN IF NOT EXISTS complete_at timestamptz,
  -- The transaction that wrote the horizons.
  ADD COLUMN IF NOT EXISTS written_by xid8,
  -- The file of session_content_blobs whose transaction ids the horizons are.
  ADD COLUMN IF NOT EXISTS blobs_file oid;

DO $session_content_collection_since_last_pass$
DECLARE
  data_schema text := current_schema();
  definition text;
  condition constant text := $condition$
          AND collection.collected_before < pg_catalog.now() - interval '20 minutes')$condition$;
BEGIN
  -- The unreferenced blobs a pass may delete, and the horizon it chose them
  -- at. NULL p_since, p_rows_from and p_blobs_from judge everything.
  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.session_content_garbage_since_v1(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz, p_limit integer,
      p_since timestamptz, p_rows_from bigint, p_blobs_from bigint,
      OUT candidates text[], OUT chosen_xmin bigint)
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
      )
      SELECT
        ARRAY(
          SELECT blob.digest
          FROM (
            -- Through session_content_blobs_session_created_idx whatever the
            -- planner knows: the workspace is checked on the rows it finds,
            -- so the primary key can't be read for the whole session instead.
            SELECT written.workspace_id, written.digest, written.xmin::text::bigint AS row_xid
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
        ),
        (SELECT oldest_xid FROM horizon)
    $body$
  $definition$, data_schema);

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.delete_session_content_garbage_v2(
      p_workspace_id uuid, p_session_id uuid, p_before timestamptz, p_candidates text[],
      p_chosen_xmin bigint)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_deleted integer;
    BEGIN
      -- The caller holds the session's content lock exclusively, so every
      -- writer that started after the candidates were chosen has committed,
      -- with an id at or past the oldest one running then.
      WITH horizon AS MATERIALIZED (
        SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint AS next_xid
      ), changed AS (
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
          AND (((SELECT next_xid FROM horizon) - snapshot_row.xmin::text::bigint) & 4294967295)
            <= (SELECT next_xid FROM horizon) - p_chosen_xmin
        UNION
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(catalog_row.content_refs->'entries') = 'array'
            THEN catalog_row.content_refs->'entries' ELSE '[]'::jsonb END)
        FROM session_attempt_tool_catalogs catalog_row
        WHERE catalog_row.workspace_id = p_workspace_id
          AND catalog_row.session_id = p_session_id
          AND catalog_row.content_refs IS NOT NULL
          AND (((SELECT next_xid FROM horizon) - catalog_row.xmin::text::bigint) & 4294967295)
            <= (SELECT next_xid FROM horizon) - p_chosen_xmin
      )
      DELETE FROM session_content_blobs
      WHERE ctid = ANY(ARRAY(
        -- One primary key lookup per candidate, never all the session's blobs
        -- (the age is checked outside, where it offers no other index).
        SELECT found.ctid
        FROM unnest(p_candidates) AS candidate(digest)
        CROSS JOIN LATERAL (
          SELECT blob.ctid, blob.created_at
          FROM session_content_blobs blob
          WHERE blob.workspace_id = p_workspace_id
            AND blob.session_id = p_session_id
            AND blob.digest = candidate.digest
          OFFSET 0
        ) found
        WHERE found.created_at < p_before
          AND NOT EXISTS (SELECT 1 FROM changed WHERE changed.digest = candidate.digest)
      ));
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
      FROM opengeni_private.session_content_garbage_since_v1(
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
        v_deleted := opengeni_private.delete_session_content_garbage_v2(
          p_workspace_id, p_session_id, v_before, v_found.candidates, v_found.chosen_xmin);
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

  -- Discovery also lists a session whose last complete pass is a week old and
  -- from before its last capture. That pass leaves nothing behind, so a
  -- session that stays quiet is not listed again.
  definition := pg_catalog.pg_get_functiondef(
    'opengeni_private.session_content_garbage_candidates_v1(integer)'::regprocedure);
  IF (length(definition) - length(replace(definition, condition, ''))) <> length(condition) THEN
    RAISE EXCEPTION 'session_content_garbage_candidates_v1 is not the expected definition';
  END IF;
  EXECUTE replace(definition, condition, condition || $condition$
        OR (changed.last_capture > collection.complete_at
          AND collection.complete_at < pg_catalog.now() - interval '7 days')$condition$);
END
$session_content_collection_since_last_pass$;

DROP FUNCTION opengeni_private.session_content_garbage_of_v1(uuid, uuid, timestamptz, integer);
DROP FUNCTION opengeni_private.delete_session_content_garbage_v1(
  uuid, uuid, timestamptz, text[], jsonb, jsonb);

REVOKE ALL ON FUNCTION opengeni_private.session_content_garbage_since_v1(
  uuid, uuid, timestamptz, integer, timestamptz, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.delete_session_content_garbage_v2(
  uuid, uuid, timestamptz, text[], bigint) FROM PUBLIC;
