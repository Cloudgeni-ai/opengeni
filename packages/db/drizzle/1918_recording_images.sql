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
