-- deployment-mode: rolling
-- The session content collector keeps only the model-request snapshots a
-- reader can still choose (docs/session-storage-lifecycle.md, "Collecting
-- unreferenced blobs").
--
-- A chat keeps one model-request snapshot per attempt, and those of its
-- earlier attempts stayed until the chat was archived. Their only reader,
-- getLatestSessionModelContext, chooses the latest snapshot from the 16 most
-- recently captured ones and never reads the others. Each of them still named
-- its body chunks, so in a long chat most of the chunks the collector kept
-- were held by a snapshot nothing could read.
--
-- Once a session holds 32 snapshots, collect_session_content_garbage_v1 now
-- first deletes those captured before the 16th most recent one (one captured
-- at the same time as that stays). A reader chooses among the same rows as
-- before.
--
-- What a deleted snapshot named can be older than any horizon an earlier pass
-- recorded (2117), so the session's record goes with it: this pass judges
-- every blob, against the few snapshots left. If the content lock is busy or
-- the batch is full, the session has no record yet and stays due. Waiting for
-- 32 makes that one complete pass in 16 attempts, not one in each.
--
-- The delete needs no content lock. A writer refreshes only its own attempt's
-- snapshot, which that refresh makes the most recent. If that row was just
-- deleted, the writer inserts it again, and like every row the choice did not
-- read it protects what it names (2134).
--
-- session_content_garbage_candidates_v1 lists every session that holds 32, also
-- one that was collected and has been quiet since, so the next passes trim the
-- existing sessions too.
--
-- Rolling: both keep their signature, owner, grants and result (the collector
-- still returns the number of blobs deleted), so the previous release uses
-- them unchanged.

DO $keep_recent_model_context_snapshots$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  definition text;
  -- The first step after the collector has checked the session.
  next_step constant text := $step$
      -- Held to the end, so the table is not rewritten during the pass.
$step$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(
    'opengeni_private.collect_session_content_garbage_v1(uuid, uuid, integer)'::regprocedure);
  IF pg_catalog.strpos(definition, 'OFFSET 15 LIMIT 1') > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, next_step, ''))
    <> pg_catalog.length(next_step) THEN
    RAISE EXCEPTION 'collect_session_content_garbage_v1 is not the expected definition';
  END IF;
  definition := pg_catalog.replace(definition, next_step, pg_catalog.format($step$
      -- The latest snapshot is chosen from the 16 most recently captured
      -- (getLatestSessionModelContext); the others are never read. They go
      -- once there are as many again, because the pass that deletes them
      -- judges every blob.
      DELETE FROM session_attempt_model_context_snapshots snapshot_row
      WHERE snapshot_row.workspace_id = p_workspace_id
        AND snapshot_row.session_id = p_session_id
        AND snapshot_row.captured_at < (
          SELECT kept.captured_at
          FROM session_attempt_model_context_snapshots kept
          WHERE kept.workspace_id = p_workspace_id
            AND kept.session_id = p_session_id
          ORDER BY kept.captured_at DESC
          OFFSET 15 LIMIT 1)
        AND EXISTS (
          SELECT 1
          FROM session_attempt_model_context_snapshots held
          WHERE held.workspace_id = p_workspace_id
            AND held.session_id = p_session_id
          OFFSET 31 LIMIT 1);
      IF FOUND THEN
        -- What they named can be older than any recorded horizon: without the
        -- record this pass judges every blob, and the session stays due until
        -- one has.
        DELETE FROM opengeni_private.session_content_collections collection
        WHERE collection.data_schema = %1$L AND collection.session_id = p_session_id;
      END IF;
$step$, data_schema) || next_step);
  EXECUTE definition;
END
$keep_recent_model_context_snapshots$;
DO $list_sessions_with_unread_snapshots$
DECLARE
  definition text;
  last_capture constant text := $step$
          max(snapshot_row.captured_at) AS last_capture
$step$;
  never_collected constant text := $step$
      WHERE collection.session_id IS NULL
$step$;
BEGIN
  definition := pg_catalog.pg_get_functiondef(
    'opengeni_private.session_content_garbage_candidates_v1(integer)'::regprocedure);
  IF pg_catalog.strpos(definition, 'changed.held') > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, last_capture, ''))
    <> pg_catalog.length(last_capture)
    OR pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, never_collected, ''))
    <> pg_catalog.length(never_collected) THEN
    RAISE EXCEPTION 'session_content_garbage_candidates_v1 is not the expected definition';
  END IF;
  definition := pg_catalog.replace(definition, last_capture, $step$
          max(snapshot_row.captured_at) AS last_capture, count(*) AS held
$step$);
  definition := pg_catalog.replace(definition, never_collected, $step$
      WHERE collection.session_id IS NULL
        -- The collector deletes the snapshots no reader chooses (2220).
        OR changed.held >= 32
$step$);
  EXECUTE definition;
END
$list_sessions_with_unread_snapshots$;
