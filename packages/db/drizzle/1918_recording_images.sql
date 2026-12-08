-- deployment-mode: rolling
-- Images pinned to a moment of a meeting (docs/recordings.md, "Images"): a
-- photo from a phone's camera during the meeting, a screenshot of the window
-- someone was looking at, or a picture added afterwards. Each image is stored
-- once in object storage, uploaded straight there through a presigned URL like
-- audio, and is pending until the API has checked its bytes are stored.
--
-- Rows follow their meeting: readable wherever the meeting is, and deleted
-- with it (the meeting's deletion workflow deletes their objects first). Only
-- the person who recorded the meeting adds or removes images; the API checks
-- that, as it does for audio.
--
-- recording.images.updated is a new recording event, for workspace and
-- organization webhooks and "This workspace" triggers.
--
-- Account and organization deletion erase image objects like audio pieces:
-- the organization-closure inventory and the departing member's retention
-- sweep both list recording_images.object_key.
--
-- Rolling: a new table the previous release never reads, and wider CHECKs
-- the previous release's writes still pass.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE recording_images (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  recording_id uuid NOT NULL,
  id uuid NOT NULL,
  position_milliseconds integer NOT NULL,
  captured_at timestamptz NOT NULL,
  source text NOT NULL,
  mime_type text NOT NULL,
  byte_length integer NOT NULL,
  sha256 text NOT NULL,
  width integer,
  height integer,
  context jsonb,
  object_key text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  created_by_subject_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  uploaded_at timestamptz,
  CONSTRAINT recording_images_pkey PRIMARY KEY (recording_id, id),
  CONSTRAINT recording_images_values_chk CHECK (
    position_milliseconds BETWEEN 0 AND 36000000
    AND source IN ('camera', 'screenshot', 'upload')
    AND mime_type IN ('image/jpeg', 'image/png', 'image/webp')
    AND byte_length BETWEEN 1 AND 20971520
    AND sha256 ~ '^[0-9a-f]{64}$'
    AND (width IS NULL OR width BETWEEN 1 AND 100000)
    AND (height IS NULL OR height BETWEEN 1 AND 100000)
    AND (context IS NULL OR (jsonb_typeof(context) = 'object' AND octet_length(context::text) <= 200000))
    AND octet_length(object_key) BETWEEN 1 AND 1024
    AND octet_length(created_by_subject_id) BETWEEN 1 AND 1024
    AND ((state = 'pending' AND uploaded_at IS NULL) OR (state = 'uploaded' AND uploaded_at IS NOT NULL))
  ),
  CONSTRAINT recording_images_recording_fk FOREIGN KEY (workspace_id, recording_id)
    REFERENCES recordings(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT recording_images_workspace_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE recording_images IS 'Images pinned to a moment of a meeting; their bytes are in object storage.';

CREATE UNIQUE INDEX recording_images_object_key_uq ON recording_images (object_key);
CREATE INDEX recording_images_recording_idx
  ON recording_images (workspace_id, recording_id, position_milliseconds);

ALTER TABLE recording_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE recording_images FORCE ROW LEVEL SECURITY;
-- Like the meeting's notes and edits: visible where its meeting is visible.
CREATE POLICY workspace_isolation ON recording_images
  USING (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND EXISTS (
      SELECT 1 FROM recordings parent
      WHERE parent.workspace_id = recording_images.workspace_id
        AND parent.id = recording_images.recording_id
    )
  )
  WITH CHECK (
    opengeni_private.workspace_rls_visible(account_id, workspace_id)
    AND EXISTS (
      SELECT 1 FROM recordings parent
      WHERE parent.workspace_id = recording_images.workspace_id
        AND parent.id = recording_images.recording_id
    )
  );

REVOKE ALL ON TABLE recording_images FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE recording_images FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE recording_images TO %I', application_role);
  END LOOP;
END $$;

ALTER TABLE recording_events DROP CONSTRAINT recording_events_type_chk;
ALTER TABLE recording_events ADD CONSTRAINT recording_events_type_chk CHECK (
  type = ANY (ARRAY[
    'recording.started','recording.finished','recording.transcript.ready',
    'recording.transcript.failed','recording.transcript.current_changed',
    'recording.speakers.updated','recording.notes.updated','recording.images.updated',
    'recording.deleted'
  ]::text[])
) NOT VALID;

ALTER TABLE workspace_webhooks DROP CONSTRAINT workspace_webhooks_event_types_chk;
ALTER TABLE workspace_webhooks ADD CONSTRAINT workspace_webhooks_event_types_chk CHECK (
  cardinality(event_types) BETWEEN 1 AND 32 AND event_types <@ ARRAY[
    'turn.completed','turn.failed','turn.cancelled','turn.superseded','session.status.changed',
    'session.requiresAction','session.humanInput.requested',
    'session.notification.posted','session.notification.withdrawn',
    'session.agentCall.ringing','session.agentCall.settled',
    'usage.threshold_reached','usage.exhausted','usage.period_reset',
    'recording.started','recording.finished','recording.transcript.ready',
    'recording.transcript.failed','recording.transcript.current_changed',
    'recording.speakers.updated','recording.notes.updated','recording.images.updated',
    'recording.deleted',
    'app.record.added','app.record.changed','app.record.removed','app.sql.changed'
  ]::text[]
) NOT VALID;

ALTER TABLE organization_webhooks DROP CONSTRAINT organization_webhooks_event_types_chk;
ALTER TABLE organization_webhooks ADD CONSTRAINT organization_webhooks_event_types_chk CHECK (
  cardinality(event_types) BETWEEN 1 AND 32 AND event_types <@ ARRAY[
    'turn.completed','turn.failed','turn.cancelled','turn.superseded','session.status.changed',
    'session.requiresAction','session.humanInput.requested',
    'session.notification.posted','session.notification.withdrawn',
    'session.agentCall.ringing','session.agentCall.settled',
    'recording.started','recording.finished','recording.transcript.ready',
    'recording.transcript.failed','recording.transcript.current_changed',
    'recording.speakers.updated','recording.notes.updated','recording.images.updated',
    'recording.deleted'
  ]::text[]
) NOT VALID;

-- Erasers. Each patch replaces one exact anchor in the current definition and
-- stops if that anchor has drifted, as 1595_account_deletion.sql does.
ALTER TABLE organization_user_retention_object_obligations
  DROP CONSTRAINT organization_user_retention_object_obligations_shape_check,
  ADD CONSTRAINT organization_user_retention_object_obligations_shape_check CHECK (
    object_kind IN ('file','session_recording','browser_state_artifact','browser_state_upload',
      'transcription_recording_object','video_staging_reference','workspace_artifact_version',
      'editable_artifact_blob','workspace_capture_manifest','workspace_capture_tree_index',
      'workspace_capture_blob','site_file','site_sql','recording_chunk','app_package_export',
      'recording_image')
    AND octet_length(source_id) BETWEEN 1 AND 2048
    AND octet_length(convert_to(object_bucket, 'UTF8')) BETWEEN 1 AND 1024
    AND octet_length(convert_to(object_key, 'UTF8')) BETWEEN 1 AND 4096
  ) NOT VALID;

DO $patch$
DECLARE
  definition text;
  anchor constant text := $a$
      ) source WHERE nullif(source.key, '') IS NOT NULL$a$;
BEGIN
  definition := pg_get_functiondef('opengeni_private.account_deletion_work_v1(text,jsonb)'::regprocedure);
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'recording images account deletion anchor drift';
  END IF;
  definition := replace(definition, anchor, $body$
        UNION ALL SELECT 'object', object_key, configured_bucket FROM recording_images WHERE workspace_id = workspace_value$body$ || anchor);
  EXECUTE definition;
END $patch$;

DO $patch$
DECLARE
  definition text;
  anchor constant text := $a$  ORDER BY 1, 2$a$;
BEGIN
  definition := pg_get_functiondef('opengeni_private.organization_retention_object_candidates(uuid,uuid)'::regprocedure);
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'recording images retention storage anchor drift';
  END IF;
  definition := replace(definition, anchor, $body$
  UNION ALL
  SELECT 'recording_image', i.recording_id::text || ':' || i.id, NULL::text, i.object_key
  FROM recording_images i CROSS JOIN member WHERE i.account_id = p_account_id AND i.workspace_id = member.personal_workspace_id
$body$ || anchor);
  EXECUTE definition;
END $patch$;

DO $patch$
DECLARE
  definition text;
  anchor constant text := $a$ ORDER BY recording_id, track_number, chunk_number FOR UPDATE;$a$;
BEGIN
  definition := pg_get_functiondef(format('%I.finalize_organization_retention_deletion(uuid,uuid,uuid,text)', current_schema())::regprocedure);
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'recording images retention finalize anchor drift';
  END IF;
  definition := replace(definition, anchor, anchor || $body$
  PERFORM 1 FROM recording_images WHERE workspace_id = member.personal_workspace_id ORDER BY recording_id, id FOR UPDATE;$body$);
  EXECUTE definition;
END $patch$;

DO $patch$
DECLARE
  definition text;
  anchor constant text := $a$'recording_chunk', 'app_package_export'
    )$a$;
BEGIN
  definition := pg_get_functiondef(format('%I.record_organization_retention_object_deleted(uuid,uuid,uuid,text,text,text,text)', current_schema())::regprocedure);
  IF length(definition) - length(replace(definition, anchor, '')) <> length(anchor) THEN
    RAISE EXCEPTION 'recording images retention object kinds anchor drift';
  END IF;
  definition := replace(definition, anchor, $r$'recording_chunk', 'app_package_export', 'recording_image'
    )$r$);
  EXECUTE definition;
END $patch$;
