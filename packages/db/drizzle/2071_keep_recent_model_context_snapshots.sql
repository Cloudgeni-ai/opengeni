-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: it deletes only collection marks, one small row per collected session, never chat content
-- The session content collector keeps only the model-request snapshots a
-- reader can still choose (docs/session-storage-lifecycle.md, "Collecting
-- unreferenced blobs").
--
-- A chat keeps one model-request snapshot per attempt, and nothing deleted
-- the snapshots of its earlier attempts until the chat was archived. The
-- only reader, getLatestSessionModelContext, chooses the latest snapshot
-- from the 16 most recently captured ones and never reads the others. Each
-- kept snapshot still names its body chunks, so on a long chat almost every
-- chunk the collector found was held by a snapshot nothing could read.
--
-- collect_session_content_garbage_v1 now first deletes the snapshots of the
-- session captured before its 16th most recent one (ties with that one stay),
-- then collects blobs as before (1988), in the same call, so the chunks only
-- those snapshots named are found by the same pass. What a reader chooses is
-- unchanged: every row it can choose stays. The delete needs no content
-- lock: a writer only refreshes its own attempt's row, which a concurrent
-- refresh moves to the top (the delete rechecks the row and keeps it), and a
-- writer whose row was deleted inserts it again; the blob collection that
-- follows already treats new and changed rows as referencing.
--
-- Sessions that were collected while holding more snapshots than that lose
-- their collection mark, so the next passes revisit them.
--
-- Rolling: same signature, so owner and grants stay, and callers see the same
-- result (the number of blobs deleted).
SET LOCAL lock_timeout = '5s';

DO $keep_recent_model_context_snapshots$
DECLARE
  v_schema text := current_schema();
BEGIN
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
      -- The latest snapshot is chosen from the 16 most recently captured
      -- (getLatestSessionModelContext); older ones are never read.
      DELETE FROM session_attempt_model_context_snapshots snapshot_row
      WHERE snapshot_row.workspace_id = p_workspace_id
        AND snapshot_row.session_id = p_session_id
        AND snapshot_row.captured_at < (
          SELECT kept.captured_at
          FROM session_attempt_model_context_snapshots kept
          WHERE kept.workspace_id = p_workspace_id
            AND kept.session_id = p_session_id
          ORDER BY kept.captured_at DESC
          OFFSET 15 LIMIT 1);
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
  $definition$, v_schema);

  -- Revisit the sessions already collected that still hold snapshots no
  -- reader can choose.
  DELETE FROM opengeni_private.session_content_collections collection
  WHERE collection.data_schema = v_schema
    AND EXISTS (
      SELECT 1
      FROM session_attempt_model_context_snapshots snapshot_row
      WHERE snapshot_row.workspace_id = collection.workspace_id
        AND snapshot_row.session_id = collection.session_id
      OFFSET 16 LIMIT 1);
END
$keep_recent_model_context_snapshots$;
