-- deployment-mode: rolling
-- Captures whose device never came back. A meeting or dictation stays
-- `capturing` until the device that records it finalizes it. When that device
-- is lost (a cleared browser, an uninstalled app, a broken phone), nothing
-- ever does: the meeting reads "In progress" forever and a dictation's audio
-- is kept with no one to use it. list_due_recording_retention_v1 now also
-- returns captures with no new audio for seven days, after which a device
-- coming back is no longer expected:
--
--   * a dictation as kind 'recording', which deletes it as retention deletes
--     a meeting (dictations are deleted once used anyway);
--   * a meeting as kind 'abandoned_capture': the worker ends it with the
--     audio that arrived (endAbandonedRecordingCapture), keeping it, so its
--     owner can transcribe it or delete it.
--
-- The first two branches are copied unchanged from the baseline
-- (0977_baseline_01), the function's latest definition. CREATE OR REPLACE
-- keeps the definer's owner and grants; the search path is pinned again
-- below as the baseline had it.
--
-- Rolling: the previous worker sends any kind other than 'recording' down its
-- audio-retention path, where beginRecordingAudioExpiry returns null for a
-- recording still capturing, so it skips abandoned meetings and deletes
-- abandoned dictations exactly as the new worker does.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE OR REPLACE FUNCTION opengeni_private.list_due_recording_retention_v1(p_limit integer) RETURNS TABLE(kind text, account_id uuid, workspace_id uuid, recording_id uuid, owner_subject_id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
  WITH retention AS (
    SELECT workspace.id AS workspace_id,
      CASE WHEN pg_catalog.jsonb_typeof(workspace.settings #> '{recordings,retention,audioDays}') = 'number'
        THEN least(greatest(floor((workspace.settings #>> '{recordings,retention,audioDays}')::numeric), 0), 36500)::integer
      END AS audio_days,
      CASE WHEN pg_catalog.jsonb_typeof(workspace.settings #> '{recordings,retention,transcriptDays}') = 'number'
        THEN least(greatest(floor((workspace.settings #>> '{recordings,retention,transcriptDays}')::numeric), 1), 36500)::integer
      END AS transcript_days
    FROM workspaces workspace
    WHERE pg_catalog.jsonb_typeof(workspace.settings #> '{recordings,retention}') = 'object'
  )
  (
    SELECT 'recording', recording.account_id, recording.workspace_id, recording.id,
      recording.owner_subject_id
    FROM retention
    JOIN recordings recording ON recording.workspace_id = retention.workspace_id
    WHERE retention.transcript_days IS NOT NULL
      AND recording.purpose = 'meeting'
      AND recording.state IN ('ready', 'failed')
      AND coalesce(recording.capture_ended_at, recording.started_at)
        < pg_catalog.now() - pg_catalog.make_interval(days => retention.transcript_days)
    ORDER BY recording.started_at, recording.id
    LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
  )
  UNION ALL
  (
    SELECT 'audio', recording.account_id, recording.workspace_id, recording.id,
      recording.owner_subject_id
    FROM retention
    JOIN recordings recording ON recording.workspace_id = retention.workspace_id
    WHERE retention.audio_days IS NOT NULL
      AND recording.purpose = 'meeting'
      AND recording.state IN ('ready', 'failed')
      AND (
        (
          recording.audio_deleted_at IS NULL
          AND coalesce(recording.capture_ended_at, recording.started_at)
            < pg_catalog.now() - pg_catalog.make_interval(days => retention.audio_days)
          AND NOT EXISTS (
            SELECT 1 FROM recording_transcript_versions version
            WHERE version.workspace_id = recording.workspace_id
              AND version.recording_id = recording.id
              AND version.state IN ('queued', 'processing')
          )
        )
        -- Stamped, but the worker stopped before every object was gone.
        OR (
          recording.audio_deleted_at IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM recording_chunks chunk
              WHERE chunk.workspace_id = recording.workspace_id
                AND chunk.recording_id = recording.id
            )
            OR EXISTS (
              SELECT 1 FROM recording_tracks track
              WHERE track.workspace_id = recording.workspace_id
                AND track.recording_id = recording.id
                AND track.prepared_object_key IS NOT NULL
            )
          )
        )
      )
    ORDER BY recording.started_at, recording.id
    LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
  )
  UNION ALL
  -- Captures no device has sent audio for in seven days, in every workspace.
  (
    SELECT CASE WHEN recording.purpose = 'dictation' THEN 'recording' ELSE 'abandoned_capture' END,
      recording.account_id, recording.workspace_id, recording.id, recording.owner_subject_id
    FROM recordings recording
    WHERE recording.state = 'capturing'
      AND recording.purpose IN ('meeting', 'dictation')
      AND greatest(recording.started_at, recording.updated_at)
        < pg_catalog.now() - pg_catalog.make_interval(days => 7)
      AND NOT EXISTS (
        SELECT 1 FROM recording_chunks chunk
        WHERE chunk.workspace_id = recording.workspace_id
          AND chunk.recording_id = recording.id
          AND greatest(chunk.created_at, coalesce(chunk.uploaded_at, chunk.created_at))
            >= pg_catalog.now() - pg_catalog.make_interval(days => 7)
      )
    ORDER BY recording.started_at, recording.id
    LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
  );
$$;

DO $retention_search_path$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.list_due_recording_retention_v1(integer) SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END $retention_search_path$;
