-- deployment-mode: rolling
-- Voice calls become recordings, and recording excerpts become retained
-- session media.
--
-- recordings: purpose 'call' (what a caller said and showed in a voice call,
-- on the call's clock, private to the caller), tracks of source
-- 'shared_video' (the camera or screen they shared, one JPEG frame per
-- chunk), and four nullable columns: session_id (the chat a call belongs to,
-- or a dictation was taken into), realtime_id (the call), taken_at (when a
-- dictation was taken into that chat) and attached_turn_id (the turn whose
-- message carried the dictation's reference). No foreign keys: a recording
-- outlives neither its chat's deletion nor its own retention by more than a
-- day, and the worker reads them only with the chat's own ids.
--
-- retained_screenshot_artifacts is the lifecycle of server-made media inside
-- a tool result that history replays byte for byte. It now also keeps the
-- excerpts the recording tools cut: audio (audio/mpeg or audio/wav, so no
-- width or height) and JPEG frames. An excerpt stores its expiry when it is
-- cut: the workspace's recordings.retention.audioDays from then, or null when
-- that is unset (kept until its chat is deleted). Expiry only ever moves
-- earlier: the reaper's claim (2062) also expires a ready excerpt once its
-- ready_at plus the workspace's current audioDays has passed, so shortening N
-- (or setting 0) reaches excerpts already kept at the next pass, while
-- lengthening or unsetting N never extends one. An expired row stays expired,
-- so the history item that showed it changes once and never comes back.
-- Deleting the chat already sets session_id null, which queues the row for
-- the reaper (queue_detached_retained_screenshot), so excerpts leave with
-- their chat.
--
-- files.read_through_session_id marks a file whose only read authority is a
-- chat: an excerpt's file, set when it is cut and never changed (it keeps the
-- id after the chat is deleted, until the reaper removes the file). No read
-- by file id serves such a file; 2061 applies that rule to the SQL routines
-- that read files by id. No foreign key, for the same reason as above.
--
-- Eviction under the workspace quota (make_room_for_retained_screenshot
-- below) frees the rows that expire first, as before, and counts a row with
-- no expiry as if it expired 30 days after it was ready, the time a
-- screenshot is kept. A screenshot-only workspace, where every row has an
-- expiry, evicts in exactly the order it did; a brand-new screenshot never
-- goes before an older excerpt kept with its chat merely because a null
-- sorted last.
--
-- Rolling: every change only widens what is accepted. The previous release
-- never writes purpose 'call', source 'shared_video', audio media or a null
-- width, height or retention, and never reads the new columns. The new
-- retention branch returns kind 'recording', which the previous worker
-- already deletes as it deletes a dictation. The eviction function keeps its
-- signature, owner and grants, and treats every row the previous release
-- writes (a screenshot with an expiry) as before; so does the retained-media
-- claim, redefined in 2062.
--
-- Two indexes follow as their own concurrent migrations: 2058 keeps one
-- recording per voice call (creating it again from another tab or after a
-- reload finds the same one; empty when built, since no earlier release
-- writes purpose 'call'), and 2059 finds a chat's call recordings and taken
-- dictations at each turn that may carry their references.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE recordings
  DROP CONSTRAINT recordings_purpose_chk,
  ADD CONSTRAINT recordings_purpose_chk CHECK (
    purpose IN ('meeting', 'browser', 'dictation', 'call')
    AND (error_code IS NULL OR octet_length(error_code) BETWEEN 1 AND 128)
    AND (error_message IS NULL OR octet_length(error_message) BETWEEN 1 AND 2048)
  ) NOT VALID;

ALTER TABLE recordings
  ADD COLUMN IF NOT EXISTS session_id uuid,
  ADD COLUMN IF NOT EXISTS realtime_id uuid,
  ADD COLUMN IF NOT EXISTS taken_at timestamptz,
  ADD COLUMN IF NOT EXISTS attached_turn_id uuid;
COMMENT ON COLUMN recordings.session_id IS
  'A call recording''s chat, or the chat a dictation was taken into; null otherwise.';
COMMENT ON COLUMN recordings.realtime_id IS
  'A call recording''s voice call (session_realtime_modes.id); null otherwise.';
COMMENT ON COLUMN recordings.taken_at IS
  'When a dictation was taken into session_id; the message that names it in dictationRecordingIds carries its reference.';

-- Where a run of chunks begins: a call recorder's new container (web audio
-- restarts its MediaRecorder every two minutes) or its first frame after
-- sharing starts. The media tools decode from the run that holds a stretch,
-- not from the first chunk, and never let a frame stand across a new share.
-- A constant default adds no table rewrite; the previous release never reads
-- it and its inserts take the default.
ALTER TABLE recording_chunks
  ADD COLUMN IF NOT EXISTS starts_run boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN recording_chunks.starts_run IS
  'The chunk begins a new run (a new audio container, or the first frame of a share).';
COMMENT ON COLUMN recordings.attached_turn_id IS
  'The turn whose message carried a taken dictation''s reference to the chat''s agent.';

ALTER TABLE recording_tracks
  DROP CONSTRAINT recording_tracks_source_chk,
  ADD CONSTRAINT recording_tracks_source_chk CHECK (
    source IN ('microphone', 'system', 'mixed', 'upload', 'browser_tab', 'shared_video')
  ) NOT VALID;

ALTER TABLE retained_screenshot_artifacts
  ALTER COLUMN width DROP NOT NULL,
  ALTER COLUMN height DROP NOT NULL,
  ALTER COLUMN retention_expires_at DROP NOT NULL;

ALTER TABLE files ADD COLUMN read_through_session_id uuid;

ALTER TABLE retained_screenshot_artifacts
  DROP CONSTRAINT retained_screenshot_artifacts_media_type_v2_chk,
  ADD CONSTRAINT retained_screenshot_artifacts_media_type_v3_chk CHECK (
    media_type IN ('image/png', 'image/jpeg', 'image/webp', 'audio/mpeg', 'audio/wav')
  ) NOT VALID,
  DROP CONSTRAINT retained_screenshot_artifacts_dimensions_chk,
  ADD CONSTRAINT retained_screenshot_artifacts_dimensions_chk CHECK (
    (
      media_type LIKE 'image/%'
      AND width BETWEEN 1 AND 16384
      AND height BETWEEN 1 AND 16384
      AND width::bigint * height::bigint <= 67108864
    )
    OR (media_type LIKE 'audio/%' AND width IS NULL AND height IS NULL)
  ) NOT VALID;

-- The function's latest definition (1971) with one more branch at the end:
-- call recordings a day after the server created them (created_at, never the
-- client's clock), or at once in a workspace that keeps no recording audio
-- (audioDays 0), in any state, as kind 'recording'. CREATE OR REPLACE keeps
-- the definer's owner and grants; the search path is pinned again below as
-- before.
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
  )
  UNION ALL
  -- Call recordings a day after the server created them, captured or not, or
  -- at once where the workspace now keeps no recording audio: the excerpts
  -- the chat's agent fetched are separate files with their own expiry.
  (
    SELECT 'recording', recording.account_id, recording.workspace_id, recording.id,
      recording.owner_subject_id
    FROM recordings recording
    WHERE recording.purpose = 'call'
      AND recording.state <> 'deleting'
      AND (
        recording.created_at < pg_catalog.now() - pg_catalog.make_interval(days => 1)
        OR EXISTS (
          SELECT 1 FROM retention
          WHERE retention.workspace_id = recording.workspace_id
            AND retention.audio_days = 0
        )
      )
    ORDER BY recording.created_at, recording.id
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

-- The quota eviction's definition (baseline, path re-pinned by 1866) with one
-- change to its order, explained at the top: a row without an expiry counts
-- as expiring 30 days after it was ready. CREATE OR REPLACE keeps the owner,
-- ACL and signature; the path stays pg_catalog, pg_temp.
DO $retained_media_eviction$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.make_room_for_retained_screenshot(p_account_id uuid, p_workspace_id uuid, p_needed_bytes bigint)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
    DECLARE
      leaving bigint;
      candidate record;
    BEGIN
      -- The quota is workspace-wide, so eviction sees every image of the
      -- workspace regardless of session visibility. The caller must already
      -- be scoped to that workspace; nothing about the rows is returned.
      IF NOT opengeni_private.workspace_rls_visible(p_account_id, p_workspace_id) THEN
        RAISE EXCEPTION 'retained screenshot workspace is not in scope' USING ERRCODE = '42501';
      END IF;
      SELECT coalesce(sum(A.size_bytes), 0)::bigint INTO leaving
      FROM {{schema}}.retained_screenshot_artifacts A
      WHERE A.account_id = p_account_id
        AND A.workspace_id = p_workspace_id
        AND A.status IN ('cleanup_queued', 'cleanup_pending');
      IF leaving >= p_needed_bytes THEN
        RETURN leaving;
      END IF;
      FOR candidate IN
        SELECT A.artifact_id, A.size_bytes
        FROM {{schema}}.retained_screenshot_artifacts A
        WHERE A.account_id = p_account_id
          AND A.workspace_id = p_workspace_id
          AND A.status = 'ready'
        ORDER BY coalesce(
            A.retention_expires_at,
            coalesce(A.ready_at, A.created_at) + interval '30 days'
          ),
          A.artifact_id
        FOR UPDATE SKIP LOCKED
      LOOP
        UPDATE {{schema}}.retained_screenshot_artifacts
        SET status = 'cleanup_queued',
          cleanup_reason = 'evicted',
          updated_at = clock_timestamp()
        WHERE artifact_id = candidate.artifact_id;
        leaving := leaving + candidate.size_bytes;
        EXIT WHEN leaving >= p_needed_bytes;
      END LOOP;
      RETURN leaving;
    END;
$body$;
$definition$, '{{schema}}', data_schema);
END $retained_media_eviction$;
