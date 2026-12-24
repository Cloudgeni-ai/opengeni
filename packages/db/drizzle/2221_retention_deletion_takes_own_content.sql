-- deployment-mode: rolling
-- contract-step: the two dropped routines are owner-only helpers. Only the retention routines call them, and this migration recreates them and replaces their callers in the same transaction.
-- Deletion after the retention period also takes the member's Only me chats,
-- meetings and other recordings, spreadsheets, presentations, documents and
-- apps in the organization's workspaces, with their files and stored objects.
--
-- One list decides, and the preview, the deletion and the check afterwards all
-- read it. It holds what only the member could open, and what of that somebody
-- else might still use. That part stays, and the preview says why.
--
-- Turn usage, usage events and billing records name a chat by its id and stay.
--
-- A member can have thousands of chats, so a caller that asks for steps gets
-- them: each call takes a part, commits, and says that more is left. A caller
-- that does not ask, like the previous release, gets everything in one call.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- What the steps of a deletion that is not finished have taken so far.
ALTER TABLE organization_user_retention_deletions
  ADD COLUMN IF NOT EXISTS own_content_taken jsonb;

-- They change shape here. Only the routines below call them.
DROP FUNCTION IF EXISTS opengeni_private.retention_counts_v1(uuid, uuid);
DROP FUNCTION IF EXISTS opengeni_private.retention_files_named_v1(uuid, uuid, text, uuid[], uuid[]);

DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
-- Every id that something in this workspace names which is not the member's own
-- private thing: schedules and their triggers, agents, and the links of chats.
CREATE OR REPLACE FUNCTION opengeni_private.retention_shared_uses_v1(
  p_account_id uuid, p_workspace_id uuid, p_membership_id uuid, p_subject_id text)
RETURNS uuid[] LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  WITH others_schedule AS MATERIALIZED (
    SELECT schedule.id, schedule.agent_config, schedule.action, schedule.metadata
    FROM scheduled_tasks schedule
    WHERE schedule.account_id = p_account_id AND schedule.workspace_id = p_workspace_id
      AND schedule.deleted_at IS NULL
      AND NOT (schedule.visibility = 'user_private' AND schedule.owner_subject_id = p_subject_id)
  ), others_agent AS MATERIALIZED (
    SELECT agent.id, agent.current_revision, agent.published_revision, agent.skills
    FROM agents agent
    WHERE agent.account_id = p_account_id
      AND (agent.workspace_id = p_workspace_id OR agent.scope = 'organization')
      AND NOT (agent.visibility = 'private' AND agent.owner_subject_id = p_subject_id)
  ), source AS (
    SELECT concat_ws(' ', schedule.agent_config, schedule.action, schedule.metadata) AS content
    FROM others_schedule schedule
    UNION ALL
    SELECT concat_ws(' ', event.conditions, event.arguments) FROM event_triggers event
    WHERE event.account_id = p_account_id AND event.workspace_id = p_workspace_id
      AND event.task_id IN (SELECT schedule.id FROM others_schedule schedule)
    UNION ALL
    SELECT agent.skills::text FROM others_agent agent
    UNION ALL
    SELECT concat_ws(' ', revision.config, revision.instructions, revision.first_message)
    FROM others_agent agent JOIN agent_revisions revision ON revision.agent_id = agent.id
      AND revision.revision IN (agent.current_revision, agent.published_revision)
    UNION ALL
    SELECT chat.links::text FROM sessions chat
    WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
      AND chat.links <> '[]' AND NOT (chat.visibility = 'user_private'
        AND chat.owner_organization_membership_id = p_membership_id)
  )
  SELECT coalesce(array_agg(DISTINCT named.id[1]::uuid), '{}') FROM source
  CROSS JOIN LATERAL regexp_matches(lower(source.content),
    '[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}', 'g') AS named(id)
$function$;

-- The list. A chat stands for its whole tree. "kept_because" is null for what
-- goes; anything in doubt has a reason and stays. The Personal workspace is not
-- here: it goes as a whole.
CREATE OR REPLACE FUNCTION opengeni_private.retention_own_content_v1(
  p_account_id uuid, p_membership_id uuid, p_subject_id text)
RETURNS TABLE(resource_kind text, resource_id uuid, workspace_id uuid, kept_because text)
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  previous jsonb := jsonb_build_object(
    'workspace', current_setting('opengeni.workspace_id', true),
    'subject', current_setting('opengeni.subject_id', true),
    'agents', current_setting('opengeni.org_agents_v1', true),
    'attachments', current_setting('opengeni.session_variable_set_attachments_v1', true));
  personal_workspace uuid :=
    opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id);
  here uuid;
  named uuid[];
  going_apps uuid[];
  going_recordings uuid[];
  roots uuid[];
  kept_ids uuid[];
  kept_reasons text[];
  going uuid[] := '{}';
  going_places uuid[] := '{}';
  found_ids uuid[];
  found_reasons text[];
BEGIN
  IF p_subject_id IS NULL THEN RETURN; END IF;
  -- As nobody in particular: with a person set, the owner of the tables does not
  -- see somebody else's private chats, and they can use something too.
  PERFORM set_config('opengeni.subject_id', '', true);
  PERFORM set_config('opengeni.org_agents_v1', '1', true);
  PERFORM set_config('opengeni.session_variable_set_attachments_v1', '1', true);
  FOR here IN
    SELECT workspace.id FROM workspaces workspace
    WHERE workspace.account_id = p_account_id AND workspace.id IS DISTINCT FROM personal_workspace
    ORDER BY workspace.id
  LOOP
    PERFORM set_config('opengeni.workspace_id', here::text, true);
    roots := ARRAY(SELECT DISTINCT chat.root_session_id FROM sessions chat
      WHERE chat.account_id = p_account_id AND chat.workspace_id = here
        AND chat.visibility = 'user_private'
        AND chat.owner_organization_membership_id = p_membership_id);
    CONTINUE WHEN cardinality(roots) = 0
      AND NOT EXISTS (SELECT 1 FROM workspace_artifacts app WHERE app.workspace_id = here
        AND app.visibility = 'user_private' AND app.owner_subject_id = p_subject_id)
      AND NOT EXISTS (SELECT 1 FROM recordings recording WHERE recording.workspace_id = here
        AND recording.visibility = 'user_private' AND recording.owner_subject_id = p_subject_id)
      AND NOT EXISTS (SELECT 1 FROM editable_artifacts artifact WHERE artifact.workspace_id = here
        AND artifact.visibility = 'user_private' AND artifact.owner_subject_id = p_subject_id);
    named := opengeni_private.retention_shared_uses_v1(
      p_account_id, here, p_membership_id, p_subject_id);

    SELECT coalesce(array_agg(own.id), '{}'), coalesce(array_agg(own.reason), '{}'),
      coalesce(array_agg(own.id) FILTER (WHERE own.reason IS NULL), '{}')
    INTO found_ids, found_reasons, going_apps
    FROM (
      SELECT app.id, CASE
        WHEN EXISTS (SELECT 1 FROM site_publications publication
          WHERE publication.workspace_id = here AND publication.site_id = app.id
            AND publication.status <> 'unpublished') THEN 'published'
        WHEN EXISTS (SELECT 1 FROM app_package_installs install
          WHERE install.workspace_id = here AND install.artifact_id = app.id) THEN 'installed'
        WHEN app.id IN (SELECT unnest(named))
          OR EXISTS (SELECT 1 FROM sessions chat
            WHERE chat.workspace_id = here AND chat.site_id = app.id
              AND NOT (chat.visibility = 'user_private'
                AND chat.owner_organization_membership_id = p_membership_id))
          OR EXISTS (SELECT 1 FROM workspace_artifact_versions version
            JOIN sessions chat ON chat.workspace_id = here AND chat.id = version.source_session_id
            WHERE version.workspace_id = here AND version.artifact_id = app.id
              AND NOT (chat.visibility = 'user_private'
                AND chat.owner_organization_membership_id = p_membership_id))
          THEN 'shared_use'
      END AS reason
      FROM workspace_artifacts app
      WHERE app.account_id = p_account_id AND app.workspace_id = here
        AND app.visibility = 'user_private' AND app.owner_subject_id = p_subject_id
    ) own;
    RETURN QUERY SELECT 'apps'::text, own.id, here, own.reason
      FROM unnest(found_ids, found_reasons) AS own(id, reason);

    SELECT coalesce(array_agg(own.id), '{}'), coalesce(array_agg(own.reason), '{}'),
      coalesce(array_agg(own.id) FILTER (WHERE own.reason IS NULL), '{}')
    INTO found_ids, found_reasons, going_recordings
    FROM (
      SELECT recording.id, CASE
        WHEN EXISTS (SELECT 1 FROM recording_shares share
          WHERE share.recording_workspace_id = here AND share.recording_id = recording.id
            AND share.workspace_id IS DISTINCT FROM personal_workspace)
          THEN 'shared'
        WHEN recording.id IN (SELECT unnest(named))
          OR EXISTS (SELECT 1 FROM sessions chat
            WHERE chat.workspace_id = here AND chat.id = recording.session_id
              AND NOT (chat.visibility = 'user_private'
                AND chat.owner_organization_membership_id = p_membership_id))
          THEN 'shared_use'
      END AS reason
      FROM recordings recording
      WHERE recording.account_id = p_account_id AND recording.workspace_id = here
        AND recording.visibility = 'user_private' AND recording.owner_subject_id = p_subject_id
    ) own;
    RETURN QUERY SELECT 'recordings'::text, own.id, here, own.reason
      FROM unnest(found_ids, found_reasons) AS own(id, reason);

    RETURN QUERY SELECT 'editableArtifacts'::text, artifact.id::uuid, here, CASE
        WHEN artifact.id::uuid IN (SELECT unnest(named))
          OR EXISTS (SELECT 1 FROM editable_artifact_session_links link
            JOIN sessions chat ON chat.workspace_id = here AND chat.id = link.session_id
            WHERE link.account_id = p_account_id AND link.workspace_id = here
              AND link.artifact_id = artifact.id
              AND NOT (chat.visibility = 'user_private'
                AND chat.owner_organization_membership_id = p_membership_id))
          THEN 'shared_use'
      END
      FROM editable_artifacts artifact
      WHERE artifact.account_id = p_account_id AND artifact.workspace_id = here
        AND artifact.visibility = 'user_private' AND artifact.owner_subject_id = p_subject_id;

    CONTINUE WHEN cardinality(roots) = 0;
    WITH tree AS MATERIALIZED (
      SELECT chat.id, chat.root_session_id AS root, chat.site_id, chat.site_viewer_principal,
        chat.visibility = 'user_private'
          AND chat.owner_organization_membership_id IS NOT DISTINCT FROM p_membership_id AS own
      FROM sessions chat
      WHERE chat.workspace_id = here AND chat.root_session_id IN (SELECT unnest(roots))
    ), reasons(root, place, reason) AS (
      -- Somebody else can open a part of it.
      SELECT tree.root, 1, 'shared' FROM tree WHERE NOT tree.own
      UNION ALL
      SELECT tree.root, 2, 'share_link' FROM session_share_links link
      JOIN tree ON tree.id = link.session_id
      WHERE link.workspace_id = here AND link.revoked_at IS NULL
      UNION ALL
      SELECT tree.root, 3, 'slack' FROM slack_interactions thread
      JOIN tree ON tree.id = thread.session_id
      WHERE thread.workspace_id = here AND NOT (thread.visibility = 'private'
        AND thread.owning_subject_id IS NOT DISTINCT FROM p_subject_id)
      UNION ALL
      SELECT tree.root, 3, 'slack' FROM slack_shared_task_origins origin
      JOIN tree ON tree.id = origin.session_id WHERE origin.workspace_id = here
      UNION ALL
      SELECT tree.root, 4, 'shared_use' FROM scheduled_tasks schedule
      JOIN tree ON tree.id = schedule.reusable_session_id
      WHERE schedule.workspace_id = here AND schedule.deleted_at IS NULL
        AND NOT (schedule.visibility = 'user_private'
          AND schedule.owner_subject_id = p_subject_id)
      UNION ALL
      SELECT tree.root, 4, 'shared_use' FROM tree WHERE tree.id IN (SELECT unnest(named))
      UNION ALL
      -- Its work is on another chat's record.
      SELECT tree.root, 4, 'shared_use' FROM session_work_claim_revisions revision
      JOIN tree ON tree.id = revision.actor_session_id
      WHERE revision.workspace_id = here AND revision.root_session_id <> tree.root
      UNION ALL
      SELECT tree.root, 4, 'shared_use' FROM session_goal_revisions revision
      JOIN sessions chat ON chat.workspace_id = here AND chat.id = revision.session_id
      JOIN session_turns turn ON turn.workspace_id = here AND turn.id = revision.actor_turn_id
      JOIN tree ON tree.id = turn.session_id
      WHERE revision.workspace_id = here AND chat.root_session_id <> tree.root
      UNION ALL
      SELECT tree.root, 4, 'shared_use' FROM external_link_turn_authorities allowed
      JOIN sessions chat ON chat.workspace_id = here AND chat.id = allowed.session_id
      JOIN session_turns turn ON turn.workspace_id = here AND turn.id = allowed.source_turn_id
      JOIN tree ON tree.id = turn.session_id
      WHERE allowed.workspace_id = here AND chat.root_session_id <> tree.root
      UNION ALL
      -- Or on the record of what the workspace has learned.
      SELECT tree.root, 4, 'shared_use' FROM governed_learning_decision_receipts decided
      JOIN tree ON tree.id = decided.session_id WHERE decided.workspace_id = here
      UNION ALL
      -- An app that stays keeps the chats that made it and the chats in it.
      SELECT tree.root, 5, 'app' FROM tree
      WHERE tree.site_id IS NOT NULL AND (tree.site_viewer_principal NOT IN ('*', 'user:' || p_subject_id)
        OR EXISTS (SELECT 1 FROM workspace_artifacts app WHERE app.workspace_id = here
          AND app.id = tree.site_id AND app.id NOT IN (SELECT unnest(going_apps))))
      UNION ALL
      SELECT tree.root, 5, 'app' FROM workspace_artifact_versions version
      JOIN tree ON tree.id = version.source_session_id
      WHERE version.workspace_id = here AND version.artifact_id NOT IN (SELECT unnest(going_apps))
      UNION ALL
      SELECT tree.root, 5, 'app' FROM workspace_artifact_events event
      JOIN tree ON tree.id = event.source_session_id
      WHERE event.workspace_id = here AND event.artifact_id NOT IN (SELECT unnest(going_apps))
      UNION ALL
      SELECT tree.root, 6, 'recording' FROM recordings recording
      JOIN tree ON tree.id = recording.session_id
      WHERE recording.workspace_id = here
        AND recording.id NOT IN (SELECT unnest(going_recordings))
    ), first_reason AS MATERIALIZED (
      SELECT DISTINCT ON (reasons.root) reasons.root, reasons.reason
      FROM reasons ORDER BY reasons.root, reasons.place
    )
    SELECT coalesce(array_agg(first_reason.root), '{}'), coalesce(array_agg(first_reason.reason), '{}')
    INTO kept_ids, kept_reasons FROM first_reason;
    RETURN QUERY SELECT 'chats'::text, kept.id, here, kept.reason
      FROM unnest(kept_ids, kept_reasons) AS kept(id, reason);
    SELECT going || coalesce(array_agg(root.id), '{}'), going_places || coalesce(array_agg(here), '{}')
    INTO going, going_places
    FROM unnest(roots) AS root(id) WHERE root.id NOT IN (SELECT unnest(kept_ids));
  END LOOP;

  -- A chat that one which stays was copied from, or shares a sandbox with,
  -- stays too, and so on. What is in the Personal workspace goes.
  LOOP
    EXIT WHEN cardinality(going) = 0;
    SELECT coalesce(array_agg(stays.root), '{}'), coalesce(array_agg(stays.reason), '{}')
    INTO kept_ids, kept_reasons
    FROM (
      SELECT DISTINCT ON (used.root) used.root, used.reason FROM (
        SELECT source.root_session_id AS root, 'copied' AS reason
        FROM sessions fork JOIN sessions source ON source.id = fork.forked_from_session_id
        WHERE fork.account_id = p_account_id AND source.account_id = p_account_id
          AND fork.forked_from_session_id IS NOT NULL
          AND fork.workspace_id IS DISTINCT FROM personal_workspace
          AND source.root_session_id IN (SELECT unnest(going))
          AND fork.root_session_id NOT IN (SELECT unnest(going))
        UNION ALL
        SELECT chat.root_session_id, 'shared_sandbox'
        FROM sessions chat JOIN sessions other ON other.workspace_id = chat.workspace_id
          AND other.sandbox_group_id = chat.sandbox_group_id
        WHERE chat.account_id = p_account_id
          AND chat.root_session_id IN (SELECT unnest(going))
          AND other.root_session_id <> chat.root_session_id
          AND other.root_session_id NOT IN (SELECT unnest(going))
      ) used ORDER BY used.root, used.reason
    ) stays;
    EXIT WHEN cardinality(kept_ids) = 0;
    RETURN QUERY SELECT 'chats'::text, place.id, place.workspace, kept.reason
      FROM unnest(going, going_places) AS place(id, workspace)
      JOIN unnest(kept_ids, kept_reasons) AS kept(id, reason) ON kept.id = place.id;
    SELECT coalesce(array_agg(place.id), '{}'), coalesce(array_agg(place.workspace), '{}')
    INTO going, going_places
    FROM unnest(going, going_places) AS place(id, workspace)
    WHERE place.id NOT IN (SELECT unnest(kept_ids));
  END LOOP;
  RETURN QUERY SELECT 'chats'::text, place.id, place.workspace, NULL::text
    FROM unnest(going, going_places) AS place(id, workspace);
  PERFORM set_config('opengeni.workspace_id', coalesce(previous ->> 'workspace', ''), true);
  PERFORM set_config('opengeni.subject_id', coalesce(previous ->> 'subject', ''), true);
  PERFORM set_config('opengeni.org_agents_v1', coalesce(previous ->> 'agents', ''), true);
  PERFORM set_config('opengeni.session_variable_set_attachments_v1',
    coalesce(previous ->> 'attachments', ''), true);
END $function$;

-- The pictures and server files of an app version: which folder, and the
-- content that names each.
CREATE OR REPLACE FUNCTION opengeni_private.retention_app_parts_v1(
  p_asset_manifest jsonb, p_server_manifest jsonb)
RETURNS TABLE(kind text, folder text, sha256 text) LANGUAGE sql IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT manifest.kind, manifest.folder, entry.value ->> 'sha256'
  FROM (VALUES
    ('asset', '/workspace-artifacts/assets/', p_asset_manifest),
    ('server', '/app-server-files/', p_server_manifest)
  ) AS manifest(kind, folder, content)
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(manifest.content -> 'files') = 'array'
      THEN manifest.content -> 'files' ELSE '[]'::jsonb END) AS entry(value)
  WHERE entry.value ->> 'sha256' ~ '^[0-9a-f]{64}$'
$function$;

-- The stored objects of some of that content, in the workspace that is set. An
-- object that something else in the workspace still names is not here.
CREATE OR REPLACE FUNCTION opengeni_private.retention_own_objects_v1(
  p_account_id uuid, p_workspace_id uuid, p_apps uuid[], p_artifacts uuid[], p_recordings uuid[],
  p_chats uuid[])
RETURNS TABLE(object_kind text, source_id text, object_key text) LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  WITH version AS MATERIALIZED (
    SELECT own.* FROM workspace_artifact_versions own
    WHERE own.workspace_id = p_workspace_id AND own.artifact_id IN (SELECT unnest(p_apps))
  ), upload AS MATERIALIZED (
    SELECT DISTINCT (regexp_match(version.content_key,
      '/workspace-artifacts/blobs/([0-9a-f-]{36})\.html$'))[1] AS id
    FROM version
    WHERE NOT EXISTS (SELECT 1 FROM workspace_artifact_versions other
      WHERE other.workspace_id = p_workspace_id AND other.content_key = version.content_key
        AND other.artifact_id NOT IN (SELECT unnest(p_apps)))
  ), shared_part AS MATERIALIZED (
    SELECT DISTINCT part.kind, part.folder, part.sha256 FROM version
    CROSS JOIN LATERAL opengeni_private.retention_app_parts_v1(
      version.asset_manifest, version.server_manifest) part
  ), chat AS MATERIALIZED (
    SELECT session.id FROM sessions session
    WHERE session.workspace_id = p_workspace_id
      AND session.root_session_id IN (SELECT unnest(p_chats))
  ), blob AS MATERIALIZED (
    SELECT own.artifact_id, own.id, own.object_reference FROM editable_artifact_blob_refs own
    WHERE own.account_id = p_account_id AND own.workspace_id = p_workspace_id
      AND own.artifact_id IN (SELECT replace(artifact.id::text, '-', '')
        FROM unnest(p_artifacts) AS artifact(id))
  )
  SELECT DISTINCT ON (source.object_key) source.object_kind, source.source_id, source.object_key
  FROM (
    SELECT 'workspace_artifact_version'::text AS object_kind, version.id::text AS source_id,
      version.content_key AS object_key FROM version
    WHERE NOT EXISTS (SELECT 1 FROM workspace_artifact_versions other
      WHERE other.workspace_id = p_workspace_id AND other.content_key = version.content_key
        AND other.artifact_id NOT IN (SELECT unnest(p_apps)))
    UNION ALL
    SELECT 'workspace_artifact_version', version.id::text || ':source', version.source_key
    FROM version
    WHERE NOT EXISTS (SELECT 1 FROM workspace_artifact_versions other
      WHERE other.workspace_id = p_workspace_id AND other.source_key = version.source_key
        AND other.artifact_id NOT IN (SELECT unnest(p_apps)))
    UNION ALL
    -- Named by content alone, so another app with the same picture reads it too.
    SELECT 'workspace_artifact_version',
      shared_part.kind || ':' || p_workspace_id::text || ':' || shared_part.sha256,
      'workspaces/' || p_workspace_id::text || shared_part.folder || shared_part.sha256
    FROM shared_part
    WHERE shared_part.sha256 NOT IN (
      SELECT part.sha256 FROM workspace_artifact_versions other
      CROSS JOIN LATERAL opengeni_private.retention_app_parts_v1(
        other.asset_manifest, other.server_manifest) part
      WHERE other.workspace_id = p_workspace_id
        AND other.artifact_id NOT IN (SELECT unnest(p_apps)) AND part.sha256 IS NOT NULL)
    UNION ALL
    SELECT 'workspace_artifact_version', 'upload:' || upload.id || ':' || part.ordinality::text,
      'workspaces/' || p_workspace_id::text || '/workspace-artifacts/'
        || replace(part.path, '*', upload.id)
    FROM upload
    CROSS JOIN LATERAL unnest(ARRAY[
      'uploads/*/index.html', 'uploads/*/source.json', 'uploads/*/assets.json',
      'uploads/*/server.json', 'blobs/*.html', 'sources/*.json', 'asset-manifests/*.json',
      'app-server-manifests/*.json'
    ]) WITH ORDINALITY AS part(path, ordinality)
    WHERE upload.id IS NOT NULL
    UNION ALL
    SELECT 'site_file', stored.id::text, stored.object_key FROM site_data_files stored
    WHERE stored.workspace_id = p_workspace_id AND stored.site_id IN (SELECT unnest(p_apps))
    UNION ALL
    SELECT 'site_sql', site.site_id::text, site.site_id::text FROM site_sql_databases site
    WHERE site.workspace_id = p_workspace_id AND site.site_id IN (SELECT unnest(p_apps))
    UNION ALL
    SELECT 'editable_artifact_blob', blob.artifact_id || ':' || blob.id, blob.object_reference
    FROM blob
    WHERE NOT EXISTS (SELECT 1 FROM editable_artifact_blob_refs other
      WHERE other.object_reference = blob.object_reference
        AND (other.workspace_id <> p_workspace_id OR other.artifact_id NOT IN (
          SELECT replace(artifact.id::text, '-', '') FROM unnest(p_artifacts) AS artifact(id))))
    UNION ALL
    SELECT 'recording_chunk',
      chunk.recording_id::text || ':' || chunk.track_number || ':' || chunk.chunk_number,
      chunk.object_key
    FROM recording_chunks chunk
    WHERE chunk.workspace_id = p_workspace_id
      AND chunk.recording_id IN (SELECT unnest(p_recordings))
    UNION ALL
    SELECT 'recording_chunk',
      track.recording_id::text || ':' || track.track_number || ':' || prepared.name,
      CASE WHEN prepared.name = 'prepared' THEN track.prepared_object_key
        ELSE 'workspaces/' || p_workspace_id::text || '/recordings/' || track.recording_id::text
          || '/prepared/track-' || prepared.track_number || '.' || prepared.name END
    FROM recording_tracks track
    CROSS JOIN LATERAL (VALUES
      ('prepared', track.track_number, true), ('speakers', track.track_number, track.kind <> 'video'),
      ('mp4', 0, track.kind = 'video'), ('actions.json', 0, track.kind = 'video')
    ) AS prepared(name, track_number, stored)
    WHERE track.workspace_id = p_workspace_id
      AND track.recording_id IN (SELECT unnest(p_recordings)) AND prepared.stored
    UNION ALL
    SELECT 'recording_image', image.recording_id::text || ':' || image.id, image.object_key
    FROM recording_images image
    WHERE image.workspace_id = p_workspace_id
      AND image.recording_id IN (SELECT unnest(p_recordings))
    UNION ALL
    SELECT 'session_recording', recording.id::text, recording.storage_key
    FROM session_recordings recording
    WHERE recording.workspace_id = p_workspace_id
      AND recording.session_id IN (SELECT chat.id FROM chat)
    UNION ALL
    SELECT 'video_staging_reference', reference.operation_id::text || ':' || reference.ordinal::text,
      reference.staging_object_key
    FROM video_generation_operations operation
    JOIN video_generation_references reference ON reference.operation_id = operation.id
    WHERE operation.workspace_id = p_workspace_id AND reference.workspace_id = p_workspace_id
      AND operation.session_id IN (SELECT chat.id FROM chat) AND reference.cleaned_at IS NULL
    UNION ALL
    SELECT 'workspace_capture_' || object.kind, capture.id::text || object.suffix, object.key
    FROM workspace_captures capture
    CROSS JOIN LATERAL (
      SELECT 'manifest' AS kind, '' AS suffix, capture.manifest_key AS key
      UNION ALL SELECT 'tree_index', '', capture.tree_index_key
      UNION ALL SELECT 'blob', ':' || part.ordinality::text, part.value #>> '{}'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(capture.blob_keys) = 'array'
          THEN capture.blob_keys ELSE '[]'::jsonb END) WITH ORDINALITY AS part(value, ordinality)
        WHERE jsonb_typeof(part.value) = 'string'
    ) object
    WHERE capture.workspace_id = p_workspace_id AND capture.session_id IN (SELECT chat.id FROM chat)
    UNION ALL
    SELECT 'file', 'feedback:' || feedback.id::text || ':' || shot.ordinality::text,
      shot.value ->> 'objectKey'
    FROM feedback_submissions feedback
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(feedback.screenshots) = 'array'
        THEN feedback.screenshots ELSE '[]'::jsonb END) WITH ORDINALITY AS shot(value, ordinality)
    WHERE feedback.workspace_id = p_workspace_id
      AND feedback.session_id IN (SELECT chat.id FROM chat)
  ) source
  WHERE nullif(source.object_key, '') IS NOT NULL
  ORDER BY source.object_key, source.object_kind, source.source_id
$function$;

-- Remembers which objects to erase, before the rows that name them go.
CREATE OR REPLACE FUNCTION opengeni_private.retention_note_own_objects_v1(
  p_account_id uuid, p_workspace_id uuid, p_membership_id uuid, p_operation_id uuid,
  p_object_bucket text, p_kind text, p_id uuid)
RETURNS void LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  INSERT INTO organization_user_retention_object_obligations (
    account_id, membership_id, object_kind, source_id, object_bucket, object_key,
    prepared_operation_id, object_key_hash
  )
  SELECT p_account_id, p_membership_id, stored.object_kind, stored.source_id, p_object_bucket,
    stored.object_key, p_operation_id, encode(sha256(convert_to(stored.object_key, 'UTF8')), 'hex')
  FROM opengeni_private.retention_own_objects_v1(p_account_id, p_workspace_id,
    CASE WHEN p_kind = 'apps' THEN ARRAY[p_id] ELSE '{}' END,
    CASE WHEN p_kind = 'editableArtifacts' THEN ARRAY[p_id] ELSE '{}' END,
    CASE WHEN p_kind = 'recordings' THEN ARRAY[p_id] ELSE '{}' END,
    CASE WHEN p_kind = 'chats' THEN ARRAY[p_id] ELSE '{}' END) stored
  ON CONFLICT DO NOTHING
$function$;
  $create$, pg_catalog.current_schema());
END $routines$;

-- One routine for each kind takes one item. They run while the retention
-- deletion holds its access, and say what happened: 'deleted', 'gone',
-- 'changed' when it isn't the member's own any more, 'busy' when something
-- still runs in it, and 'waiting' when a copy of it must go first.
DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_app_v1(
  p_account_id uuid, p_workspace_id uuid, p_membership_id uuid, p_subject_id text,
  p_operation_id uuid, p_object_bucket text, p_app_id uuid)
RETURNS text LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  own boolean;
BEGIN
  SELECT app.visibility = 'user_private' AND app.owner_subject_id = p_subject_id INTO own
  FROM workspace_artifacts app
  WHERE app.account_id = p_account_id AND app.workspace_id = p_workspace_id AND app.id = p_app_id
  FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF NOT own OR EXISTS (SELECT 1 FROM site_publications publication
      WHERE publication.workspace_id = p_workspace_id AND publication.site_id = p_app_id
        AND publication.status <> 'unpublished')
    OR EXISTS (SELECT 1 FROM app_package_installs install
      WHERE install.workspace_id = p_workspace_id AND install.artifact_id = p_app_id)
  THEN RETURN 'changed'; END IF;
  PERFORM opengeni_private.retention_note_own_objects_v1(p_account_id, p_workspace_id,
    p_membership_id, p_operation_id, p_object_bucket, 'apps', p_app_id);
  DELETE FROM workspace_artifact_uploads upload
  WHERE upload.workspace_id = p_workspace_id AND upload.id IN (
    SELECT (regexp_match(version.content_key,
      '/workspace-artifacts/blobs/([0-9a-f-]{36})\.html$'))[1]::uuid
    FROM workspace_artifact_versions version
    WHERE version.workspace_id = p_workspace_id AND version.artifact_id = p_app_id
      AND NOT EXISTS (SELECT 1 FROM workspace_artifact_versions other
        WHERE other.workspace_id = p_workspace_id AND other.content_key = version.content_key
          AND other.artifact_id <> p_app_id));
  DELETE FROM opengeni_private.artifact_catalog_pins pin
  WHERE pin.account_id = p_account_id AND pin.workspace_id = p_workspace_id
    AND pin.kind = 'site' AND pin.artifact_id = p_app_id::text;
  DELETE FROM workspace_artifacts app
  WHERE app.account_id = p_account_id AND app.workspace_id = p_workspace_id AND app.id = p_app_id;
  RETURN 'deleted';
END $function$;

CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_editable_v1(
  p_account_id uuid, p_workspace_id uuid, p_membership_id uuid, p_subject_id text,
  p_operation_id uuid, p_object_bucket text, p_artifact_id uuid)
RETURNS text LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  own boolean;
  editable text := replace(p_artifact_id::text, '-', '');
  v_table text;
  previous_authority text := current_setting('opengeni.editable_retention_workspace', true);
BEGIN
  SELECT artifact.visibility = 'user_private' AND artifact.owner_subject_id = p_subject_id INTO own
  FROM editable_artifacts artifact
  WHERE artifact.account_id = p_account_id AND artifact.workspace_id = p_workspace_id
    AND artifact.id = editable
  FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF NOT own THEN RETURN 'changed'; END IF;
  PERFORM opengeni_private.retention_note_own_objects_v1(p_account_id, p_workspace_id,
    p_membership_id, p_operation_id, p_object_bucket, 'editableArtifacts', p_artifact_id);
  DELETE FROM opengeni_private.artifact_catalog_pins pin
  WHERE pin.account_id = p_account_id AND pin.workspace_id = p_workspace_id
    AND pin.kind IN ('document', 'spreadsheet', 'presentation')
    AND pin.artifact_id IN (editable, p_artifact_id::text);
  PERFORM set_config('opengeni.editable_retention_workspace', p_workspace_id::text, true);
  SET CONSTRAINTS editable_artifacts_current_snapshot_fk, editable_artifact_sequence_checkpoints_transaction_fk DEFERRED;
  -- The order of erase_editable_workspace_retention_v1. The links to chats go
  -- with the artifact.
  FOREACH v_table IN ARRAY ARRAY[
    'editable_artifact_replica_leases', 'editable_artifact_live_outbox',
    'editable_artifact_materialization_results', 'editable_artifact_materialization_jobs',
    'editable_artifact_versions', 'editable_artifact_snapshots',
    'editable_artifact_blob_refs', 'editable_artifact_idempotency_receipts',
    'editable_artifact_operations', 'editable_artifact_undo_claims',
    'editable_artifact_transactions', 'editable_artifact_sequence_checkpoints'
  ] LOOP
    EXECUTE format('DELETE FROM %%I WHERE account_id = $1 AND workspace_id = $2 AND artifact_id = $3',
      v_table) USING p_account_id, p_workspace_id, editable;
  END LOOP;
  DELETE FROM editable_artifacts artifact
  WHERE artifact.account_id = p_account_id AND artifact.workspace_id = p_workspace_id
    AND artifact.id = editable;
  PERFORM set_config('opengeni.editable_retention_workspace', coalesce(previous_authority, ''), true);
  RETURN 'deleted';
END $function$;

-- A voiceprint holds only voices of recordings that still exist, so what this
-- one taught comes out again, as when a person deletes a recording: the print
-- is the mean of unit vectors, weighted by how long each voice spoke.
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_recording_v1(
  p_account_id uuid, p_workspace_id uuid, p_membership_id uuid, p_subject_id text,
  p_operation_id uuid, p_object_bucket text, p_recording_id uuid)
RETURNS text LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  own boolean;
  voice record;
  print recording_voiceprints%%ROWTYPE;
  weight bigint;
  total bigint;
  vector_length double precision;
  previous_subject text := current_setting('opengeni.subject_id', true);
BEGIN
  SELECT recording.visibility = 'user_private' AND recording.owner_subject_id = p_subject_id INTO own
  FROM recordings recording
  WHERE recording.account_id = p_account_id AND recording.workspace_id = p_workspace_id
    AND recording.id = p_recording_id
  FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF NOT own OR EXISTS (SELECT 1 FROM recording_shares share
    WHERE share.recording_workspace_id = p_workspace_id AND share.recording_id = p_recording_id
      AND share.workspace_id IS DISTINCT FROM
        opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id))
  THEN RETURN 'changed'; END IF;
  PERFORM opengeni_private.retention_note_own_objects_v1(p_account_id, p_workspace_id,
    p_membership_id, p_operation_id, p_object_bucket, 'recordings', p_recording_id);
  FOR voice IN
    SELECT spoken.learned_person_id, spoken.channel, spoken.model, spoken.embedding,
      spoken.speech_milliseconds
    FROM recording_speaker_voices spoken
    WHERE spoken.workspace_id = p_workspace_id AND spoken.recording_id = p_recording_id
      AND spoken.learned_person_id IS NOT NULL
    ORDER BY spoken.version_id, spoken.speaker_label FOR UPDATE NOWAIT
  LOOP
    SELECT * INTO print FROM recording_voiceprints learned
    WHERE learned.workspace_id = p_workspace_id AND learned.person_id = voice.learned_person_id
      AND learned.channel = voice.channel AND learned.model = voice.model
    FOR UPDATE NOWAIT;
    CONTINUE WHEN NOT FOUND;
    weight := least(voice.speech_milliseconds, 120000);
    total := print.speech_milliseconds - weight;
    IF print.sample_count <= 1 OR total <= 0
      OR cardinality(print.embedding) <> cardinality(voice.embedding)
    THEN
      DELETE FROM recording_voiceprints learned
      WHERE learned.workspace_id = p_workspace_id AND learned.person_id = voice.learned_person_id
        AND learned.channel = voice.channel AND learned.model = voice.model;
      CONTINUE;
    END IF;
    SELECT coalesce(nullif(sqrt(sum(part.value::double precision ^ 2)), 0), 1) INTO vector_length
    FROM unnest(voice.embedding) AS part(value);
    UPDATE recording_voiceprints learned SET
      embedding = (SELECT array_agg(((mean.value::double precision * print.speech_milliseconds
          - spoken.value::double precision / vector_length * weight) / total)::real
          ORDER BY mean.place)
        FROM unnest(print.embedding) WITH ORDINALITY AS mean(value, place)
        JOIN unnest(voice.embedding) WITH ORDINALITY AS spoken(value, place) USING (place)),
      speech_milliseconds = total, sample_count = print.sample_count - 1,
      updated_at = clock_timestamp()
    WHERE learned.workspace_id = p_workspace_id AND learned.person_id = voice.learned_person_id
      AND learned.channel = voice.channel AND learned.model = voice.model;
  END LOOP;
  -- What was told about it. Those rows have no key to the recording.
  PERFORM set_config('opengeni.subject_id', p_subject_id, true);
  DELETE FROM recording_events told
  WHERE told.account_id = p_account_id AND told.workspace_id = p_workspace_id
    AND told.recording_id = p_recording_id;
  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
  DELETE FROM recordings recording
  WHERE recording.account_id = p_account_id AND recording.workspace_id = p_workspace_id
    AND recording.id = p_recording_id;
  RETURN 'deleted';
END $function$;

-- A chat with its sub-chats, by the rules of an ordinary deletion of a chat:
-- nothing may still run in it, and its usage and charges keep naming it. Unlike
-- there, what the chat was allowed to use, what a schedule set up in it and
-- what a scheduled turn left in it go too. Nobody is left to use them.
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_chat_v1(
  p_account_id uuid, p_workspace_id uuid, p_membership_id uuid, p_operation_id uuid,
  p_object_bucket text, p_chat_id uuid, p_copies_go boolean)
RETURNS text LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  tree uuid[];
  sandbox_groups uuid[];
  own_groups uuid[];
  leases uuid[];
  processes uuid[];
  skill_sets text[];
  skill_set text;
  sandbox_group uuid;
  receipt record;
BEGIN
  PERFORM 1 FROM sessions root
  WHERE root.account_id = p_account_id AND root.workspace_id = p_workspace_id
    AND root.id = p_chat_id AND root.root_session_id = p_chat_id
  FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  SELECT array_agg(chat.id), array_agg(DISTINCT chat.sandbox_group_id),
    coalesce(array_agg(DISTINCT chat.skill_set_digest)
      FILTER (WHERE chat.skill_set_digest IS NOT NULL), '{}')
  INTO tree, sandbox_groups, skill_sets
  FROM (SELECT own.id, own.sandbox_group_id, own.skill_set_digest FROM sessions own
    WHERE own.workspace_id = p_workspace_id AND own.root_session_id = p_chat_id
    ORDER BY own.id FOR UPDATE NOWAIT) chat;
  -- As an ordinary deletion: against a chat that joins one of the sandboxes.
  FOREACH sandbox_group IN ARRAY sandbox_groups LOOP
    IF NOT pg_try_advisory_xact_lock(hashtextextended('sandbox-lease-admission:'
      || p_workspace_id::text || ':' || sandbox_group::text, 0)) THEN RETURN 'busy'; END IF;
  END LOOP;
  -- Again, now that the tree is locked and nothing can be added to it.
  IF EXISTS (SELECT 1 FROM sessions chat
      WHERE chat.workspace_id = p_workspace_id AND chat.root_session_id = p_chat_id
        AND (chat.id NOT IN (SELECT unnest(tree)) OR chat.visibility <> 'user_private'
          OR chat.owner_organization_membership_id IS DISTINCT FROM p_membership_id))
    OR EXISTS (SELECT 1 FROM sessions other
      WHERE other.workspace_id = p_workspace_id
        AND other.sandbox_group_id IN (SELECT unnest(sandbox_groups))
        AND other.root_session_id <> p_chat_id
        AND NOT (other.visibility = 'user_private'
          AND other.owner_organization_membership_id IS NOT DISTINCT FROM p_membership_id))
    OR EXISTS (SELECT 1 FROM session_share_links link
      WHERE link.workspace_id = p_workspace_id AND link.session_id IN (SELECT unnest(tree))
        AND link.revoked_at IS NULL)
  THEN RETURN 'changed'; END IF;
  IF EXISTS (SELECT 1 FROM session_turn_attempts attempt
      WHERE attempt.workspace_id = p_workspace_id AND attempt.session_id IN (SELECT unnest(tree))
        AND attempt.state IN ('claimed', 'running'))
    OR EXISTS (SELECT 1 FROM video_generation_operations operation
      WHERE operation.workspace_id = p_workspace_id AND operation.session_id IN (SELECT unnest(tree))
        AND operation.status IN ('preparing', 'prepared', 'accepted', 'submission_uncertain',
          'provider_started', 'retaining'))
    OR EXISTS (SELECT 1 FROM scheduled_task_runs run
      WHERE run.workspace_id = p_workspace_id AND run.session_id IN (SELECT unnest(tree))
        AND run.status NOT IN ('succeeded', 'failed', 'skipped'))
    OR EXISTS (SELECT 1 FROM session_background_commands command
      WHERE command.workspace_id = p_workspace_id AND command.session_id IN (SELECT unnest(tree))
        AND (command.state = 'running' OR (command.state = 'stopping'
          AND NOT EXISTS (SELECT 1 FROM enrollments sandbox
            WHERE sandbox.id = command.enrollment_id AND sandbox.kind = 'sandbox'
              AND sandbox.sandbox_group_id IN (SELECT unnest(sandbox_groups))))))
  THEN RETURN 'busy'; END IF;
  SELECT coalesce(array_agg(lease.id), '{}') INTO leases
  FROM (SELECT own.id FROM sandbox_leases own
    WHERE own.workspace_id = p_workspace_id
      AND own.sandbox_group_id IN (SELECT unnest(sandbox_groups))
    ORDER BY own.id FOR UPDATE NOWAIT) lease;
  IF EXISTS (SELECT 1 FROM sandbox_leases lease WHERE lease.id IN (SELECT unnest(leases))
      AND (lease.liveness <> 'cold' OR lease.refcount <> 0 OR lease.turn_holders <> 0
        OR lease.viewer_holders <> 0 OR lease.instance_id IS NOT NULL
        OR lease.archive_capture_id IS NOT NULL OR lease.reaper_hold_id IS NOT NULL
        OR lease.rotation_requested_at IS NOT NULL OR lease.provider_deadline_at IS NOT NULL
        OR (lease.provider_create_attempt IS NOT NULL
          AND lease.provider_create_attempt -> 'instanceId' = 'null'::jsonb)))
    OR EXISTS (SELECT 1 FROM sandbox_lease_holders holder
      WHERE holder.lease_id IN (SELECT unnest(leases)))
    OR EXISTS (SELECT 1 FROM sandbox_workspace_mutation_admissions admission
      WHERE admission.lease_id IN (SELECT unnest(leases)) AND admission.settled_at IS NULL)
    OR EXISTS (SELECT 1 FROM sandbox_retained_processes process
      WHERE process.lease_id IN (SELECT unnest(leases))
        AND (process.state = 'active' OR (process.provider_command ? 'supervision'
          AND process.state <> 'lost' AND (process.supervision_receipt IS NULL
            OR NOT process.supervision_output_captured))))
    OR EXISTS (SELECT 1 FROM sandbox_pty_sessions terminal
      WHERE terminal.workspace_id = p_workspace_id AND terminal.session_id IN (SELECT unnest(tree))
        AND terminal.status = 'open')
  THEN RETURN 'busy'; END IF;
  IF NOT p_copies_go AND EXISTS (SELECT 1 FROM sessions fork
    WHERE fork.account_id = p_account_id AND fork.forked_from_session_id IN (SELECT unnest(tree))
      AND fork.root_session_id <> p_chat_id)
  THEN RETURN 'waiting'; END IF;

  PERFORM opengeni_private.retention_note_own_objects_v1(p_account_id, p_workspace_id,
    p_membership_id, p_operation_id, p_object_bucket, 'chats', p_chat_id);
  -- A sandbox that another chat of the member is in too goes with the last one.
  own_groups := ARRAY(SELECT own.id FROM unnest(sandbox_groups) AS own(id)
    WHERE NOT EXISTS (SELECT 1 FROM sessions other WHERE other.workspace_id = p_workspace_id
      AND other.sandbox_group_id = own.id AND other.root_session_id <> p_chat_id));
  leases := ARRAY(SELECT lease.id FROM sandbox_leases lease WHERE lease.id IN (SELECT unnest(leases))
    AND lease.sandbox_group_id IN (SELECT unnest(own_groups)));
  SELECT coalesce(array_agg(process.id), '{}') INTO processes FROM sandbox_retained_processes process
  WHERE process.lease_id IN (SELECT unnest(leases)) OR (process.workspace_id = p_workspace_id
    AND process.session_id IN (SELECT unnest(tree)));
  DELETE FROM session_background_commands command
  WHERE command.retained_process_id IN (SELECT unnest(processes));
  DELETE FROM sandbox_pty_sessions terminal
  WHERE terminal.retained_process_id IN (SELECT unnest(processes));
  DELETE FROM sandbox_retained_processes process WHERE process.id IN (SELECT unnest(processes));
  DELETE FROM sandbox_workspace_mutation_admissions admission
  WHERE admission.workspace_id = p_workspace_id AND admission.session_id IN (SELECT unnest(tree));
  DELETE FROM sandbox_leases lease WHERE lease.id IN (SELECT unnest(leases));
  -- What it told another chat is that chat's record, and stays there.
  UPDATE session_command_receipts told
  SET actor_type = 'service', actor_attempt_id = NULL,
    actor_subject_id = 'deleted_attempt:' || told.actor_attempt_id::text
  WHERE told.workspace_id = p_workspace_id AND told.actor_type = 'agent_attempt'
    AND told.actor_subject_id IS NULL AND told.actor_attempt_id IN (
      SELECT attempt.id FROM session_turn_attempts attempt
      WHERE attempt.workspace_id = p_workspace_id AND attempt.session_id IN (SELECT unnest(tree)))
    AND (told.target_session_id IS NULL OR told.target_session_id NOT IN (SELECT unnest(tree)));
  -- These name a chat without going with it, and are only visible beside it.
  FOR receipt IN
    SELECT own.id, own.preference_id FROM company_brain_preference_proposal_receipts own
    WHERE own.account_id = p_account_id AND own.workspace_id = p_workspace_id
      AND own.session_id IN (SELECT unnest(tree))
  LOOP
    PERFORM set_config('opengeni.skill_remove_head', receipt.preference_id::text, true);
    DELETE FROM company_brain_preference_proposal_receipts own WHERE own.id = receipt.id;
  END LOOP;
  PERFORM set_config('opengeni.skill_remove_head', '', true);
  DELETE FROM scheduled_task_reusable_connection_materializations prepared
  WHERE prepared.account_id = p_account_id AND prepared.session_id IN (SELECT unnest(tree));
  DELETE FROM organization_user_resource_grants allowed
  WHERE allowed.account_id = p_account_id AND allowed.session_id IN (SELECT unnest(tree));
  INSERT INTO deleted_sessions (account_id, workspace_id, session_id, root_session_id, visibility,
    owner_organization_membership_id, owner_subject_id, site_id, site_access_root_id,
    site_viewer_principal, site_owner_subject_id)
  SELECT chat.account_id, chat.workspace_id, chat.id, chat.root_session_id, chat.visibility,
    chat.owner_organization_membership_id, chat.owner_subject_id, chat.site_id,
    chat.site_access_root_id, chat.site_viewer_principal, chat.site_owner_subject_id
  FROM sessions chat WHERE chat.workspace_id = p_workspace_id AND chat.root_session_id = p_chat_id;
  INSERT INTO deleted_session_turns (account_id, workspace_id, session_id, turn_id, billing_origin,
    initiating_human_subject_id)
  SELECT turn.account_id, turn.workspace_id, turn.session_id, turn.id, turn.billing_origin,
    turn.initiating_human_subject_id
  FROM session_turns turn
  WHERE turn.workspace_id = p_workspace_id AND turn.session_id IN (SELECT unnest(tree));
  INSERT INTO retired_session_sandbox_groups (account_id, workspace_id, sandbox_group_id)
  SELECT p_account_id, p_workspace_id, retired.id FROM unnest(own_groups) AS retired(id)
  ON CONFLICT DO NOTHING;
  DELETE FROM sessions chat WHERE chat.workspace_id = p_workspace_id AND chat.id = p_chat_id;
  -- The Skill sets that only this tree named.
  FOREACH skill_set IN ARRAY skill_sets LOOP
    DELETE FROM session_skill_sets unused
    WHERE unused.workspace_id = p_workspace_id AND unused.digest = skill_set
      AND NOT EXISTS (SELECT 1 FROM sessions other
        WHERE other.workspace_id = p_workspace_id AND other.skill_set_digest = skill_set)
      AND pg_try_advisory_xact_lock(hashtextextended(
        'session-skill-set:' || p_workspace_id::text || ':' || skill_set, 0));
  END LOOP;
  RETURN 'deleted';
END $function$;

-- One step: up to so many items, or about four seconds of them. Without a limit
-- it takes everything. An item that is locked or still runs is tried again by
-- the next step, and never holds up the others.
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_content_v1(
  p_account_id uuid, p_membership_id uuid, p_subject_id text, p_operation_id uuid,
  p_object_bucket text, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  started timestamptz;
  setting record;
  previous jsonb := '{}';
  claim uuid;
  kinds text[];
  ids uuid[];
  places uuid[];
  place integer;
  outcome text;
  taken jsonb := '{}';
  taken_count integer := 0;
  left_count integer := 0;
  waiting_count integer := 0;
  busy jsonb := '{}';
  busy_groups jsonb := '[]';
  result_value jsonb;
BEGIN
  SELECT coalesce(array_agg(own.resource_kind ORDER BY own.place, own.made_at DESC, own.resource_id), '{}'),
    coalesce(array_agg(own.resource_id ORDER BY own.place, own.made_at DESC, own.resource_id), '{}'),
    coalesce(array_agg(own.workspace_id ORDER BY own.place, own.made_at DESC, own.resource_id), '{}')
  INTO kinds, ids, places
  FROM (
    -- Apps before the chats that made them, and a copy before its original:
    -- only an original has a time here, so the others come first.
    SELECT listed.*, array_position(ARRAY['apps', 'editableArtifacts', 'recordings', 'chats'],
      listed.resource_kind) AS place, original.made_at
    FROM opengeni_private.retention_own_content_v1(p_account_id, p_membership_id, p_subject_id) listed
    LEFT JOIN (
      SELECT source.root_session_id AS id, min(source.created_at) AS made_at
      FROM sessions fork JOIN sessions source ON source.id = fork.forked_from_session_id
      WHERE fork.account_id = p_account_id AND fork.forked_from_session_id IS NOT NULL
      GROUP BY source.root_session_id
    ) original ON listed.resource_kind = 'chats' AND original.id = listed.resource_id
    WHERE listed.kept_because IS NULL
  ) own;
  started := clock_timestamp();
  IF cardinality(ids) > 0 THEN
    FOR setting IN SELECT * FROM (VALUES
      ('opengeni.workspace_id', NULL), ('opengeni.subject_id', ''),
      ('opengeni.org_agents_v1', '1'), ('opengeni.session_variable_set_attachments_v1', '1'),
      ('opengeni.sandbox_recovery_protocol_v2', '1'), ('opengeni.pending_tool_event_output_v1', '1'),
      ('lock_timeout', '2s')
    ) AS needed(name, value) LOOP
      previous := previous || jsonb_build_object(setting.name, coalesce(current_setting(setting.name, true), ''));
      IF setting.value IS NOT NULL THEN PERFORM set_config(setting.name, setting.value, true); END IF;
    END LOOP;
    -- An owner who bypasses row security has no claim of its own yet. The
    -- guards on history look for one.
    IF NOT opengeni_private.maintenance_claim_active(current_user::text, 'retention_deletion') THEN
      claim := gen_random_uuid();
      INSERT INTO opengeni_private.maintenance_claim_capabilities
        (id, backend_pid, transaction_id, operation)
      VALUES (claim, pg_backend_pid(), pg_current_xact_id(), 'retention_deletion');
    END IF;
    PERFORM opengeni_private.defer_workspace_cascade_foreign_keys();
  END IF;
  FOR place IN 1 .. cardinality(ids) LOOP
    IF p_limit IS NOT NULL AND (taken_count >= p_limit
      OR clock_timestamp() > started + CASE WHEN taken_count > 0 THEN interval '4 seconds'
        ELSE interval '20 seconds' END)
    THEN
      left_count := left_count + 1;
      CONTINUE;
    END IF;
    PERFORM set_config('opengeni.workspace_id', places[place]::text, true);
    BEGIN
      outcome := CASE kinds[place]
        WHEN 'apps' THEN opengeni_private.retention_delete_own_app_v1(p_account_id, places[place],
          p_membership_id, p_subject_id, p_operation_id, p_object_bucket, ids[place])
        WHEN 'editableArtifacts' THEN opengeni_private.retention_delete_own_editable_v1(p_account_id,
          places[place], p_membership_id, p_subject_id, p_operation_id, p_object_bucket, ids[place])
        WHEN 'recordings' THEN opengeni_private.retention_delete_own_recording_v1(p_account_id,
          places[place], p_membership_id, p_subject_id, p_operation_id, p_object_bucket, ids[place])
        ELSE opengeni_private.retention_delete_own_chat_v1(p_account_id, places[place],
          p_membership_id, p_operation_id, p_object_bucket, ids[place], p_limit IS NULL)
      END;
    EXCEPTION WHEN lock_not_available THEN
      outcome := 'busy';
    END;
    IF outcome = 'deleted' THEN
      taken_count := taken_count + 1;
      taken := taken || jsonb_build_object(kinds[place],
        coalesce((taken ->> kinds[place])::integer, 0) + 1);
    ELSIF outcome = 'waiting' THEN
      waiting_count := waiting_count + 1;
    ELSIF outcome = 'changed' THEN
      left_count := left_count + 1;
    ELSIF outcome = 'busy' THEN
      busy := busy || jsonb_build_object(kinds[place],
        coalesce((busy ->> kinds[place])::integer, 0) + 1);
      IF kinds[place] = 'chats' AND jsonb_array_length(busy_groups) < 100 THEN
        busy_groups := busy_groups || coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object(
          'workspaceId', places[place], 'sandboxGroupId', chat.sandbox_group_id))
          FROM sessions chat JOIN sandbox_leases lease ON lease.workspace_id = chat.workspace_id
            AND lease.sandbox_group_id = chat.sandbox_group_id AND lease.liveness <> 'cold'
          WHERE chat.workspace_id = places[place] AND chat.root_session_id = ids[place]), '[]');
      END IF;
    END IF;
  END LOOP;
  IF cardinality(ids) > 0 THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities opened WHERE opened.id = claim;
    FOR setting IN SELECT entry.key AS name, entry.value FROM jsonb_each_text(previous) entry LOOP
      PERFORM set_config(setting.name, setting.value, true);
    END LOOP;
  END IF;
  result_value := jsonb_build_object('taken', taken, 'left', left_count, 'busy', busy,
    'waiting', waiting_count, 'busyGroups', busy_groups);
  RETURN result_value;
END $function$;

-- What the files of deleted chats left: rows that say a file is a generated
-- video or a picture a tool made. They keep a file from going, and count for
-- the room the workspace has. In the workspace that is set.
CREATE OR REPLACE FUNCTION opengeni_private.retention_release_media_v1(
  p_workspace_id uuid, p_file_ids uuid[])
RETURNS void LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous_subject text := current_setting('opengeni.subject_id', true);
  ready bigint;
  reserved bigint;
BEGIN
  PERFORM set_config('opengeni.subject_id', '', true);
  PERFORM 1 FROM workspace_screenshot_quotas quota
  WHERE quota.workspace_id = p_workspace_id FOR UPDATE;
  WITH gone AS (
    DELETE FROM retained_screenshot_artifacts picture
    WHERE picture.workspace_id = p_workspace_id AND picture.artifact_id IN (SELECT unnest(p_file_ids))
    RETURNING picture.quota_state, picture.size_bytes
  )
  SELECT coalesce(sum(gone.size_bytes) FILTER (WHERE gone.quota_state = 'ready'), 0),
    coalesce(sum(gone.size_bytes) FILTER (WHERE gone.quota_state = 'reserved'), 0)
  INTO ready, reserved FROM gone;
  IF ready > 0 OR reserved > 0 THEN
    UPDATE workspace_screenshot_quotas quota SET ready_bytes = greatest(quota.ready_bytes - ready, 0),
      reserved_bytes = greatest(quota.reserved_bytes - reserved, 0), updated_at = clock_timestamp()
    WHERE quota.workspace_id = p_workspace_id;
  END IF;
  PERFORM 1 FROM workspace_video_generation_quotas quota
  WHERE quota.workspace_id = p_workspace_id FOR UPDATE;
  WITH gone AS (
    DELETE FROM generated_video_artifacts video
    WHERE video.workspace_id = p_workspace_id
      AND video.primary_file_id IN (SELECT unnest(p_file_ids))
    RETURNING video.size_bytes
  )
  SELECT coalesce(sum(gone.size_bytes), 0) INTO ready FROM gone;
  IF ready > 0 THEN
    UPDATE workspace_video_generation_quotas quota
    SET ready_bytes = greatest(quota.ready_bytes - ready, 0), updated_at = clock_timestamp()
    WHERE quota.workspace_id = p_workspace_id;
  END IF;
  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;

-- Lists that read the one above, and the files a member's chats leave.
DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
-- What still names a file. The chats that go with the member do not count.
CREATE OR REPLACE FUNCTION opengeni_private.retention_files_named_v1(
  p_account_id uuid, p_workspace_id uuid, p_subject_id text, p_file_ids uuid[],
  p_session_ids uuid[])
RETURNS uuid[] LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  named_files uuid[];
  draft_files uuid[];
  authors text[];
  author text;
  previous_subject text := current_setting('opengeni.subject_id', true);
  previous_agents text := current_setting('opengeni.org_agents_v1', true);
BEGIN
  -- An agent of the whole organization is hidden without this.
  PERFORM set_config('opengeni.org_agents_v1', '1', true);
  SELECT coalesce(array_agg(candidate.id), '{}') INTO named_files FROM unnest(p_file_ids) AS candidate(id)
  WHERE candidate.id::text IN (
    SELECT lower(named.value #>> '{}') FROM (
      SELECT chat.resources AS content FROM sessions chat
      WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
        AND chat.resources <> '[]' AND chat.id NOT IN (SELECT unnest(p_session_ids))
      UNION ALL
      SELECT turn.resources FROM session_turns turn
      WHERE turn.account_id = p_account_id AND turn.workspace_id = p_workspace_id
        AND turn.resources <> '[]' AND turn.session_id NOT IN (SELECT unnest(p_session_ids))
      UNION ALL
      -- An imported chat names its files in its messages alone.
      SELECT event.payload FROM sessions chat
      JOIN session_events event
        ON event.workspace_id = chat.workspace_id AND event.session_id = chat.id
      WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
        AND chat.imported_archive_import_id IS NOT NULL
        AND chat.id NOT IN (SELECT unnest(p_session_ids))
      UNION ALL
      SELECT schedule.agent_config FROM scheduled_tasks schedule
      WHERE schedule.account_id = p_account_id AND schedule.workspace_id = p_workspace_id
      UNION ALL
      SELECT run.accepted_execution_snapshot FROM scheduled_task_runs run
      WHERE run.account_id = p_account_id AND run.workspace_id = p_workspace_id
        AND run.accepted_execution_snapshot IS NOT NULL
      UNION ALL
      SELECT notice.payload FROM session_system_updates notice
      WHERE notice.account_id = p_account_id AND notice.workspace_id = p_workspace_id
        AND notice.kind = 'scheduled_occurrence'
        AND notice.session_id NOT IN (SELECT unnest(p_session_ids))
      UNION ALL
      -- Any image of the workspace can be an avatar, not only a generated one.
      SELECT chat.avatar FROM sessions chat
      WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
        AND chat.avatar IS NOT NULL AND chat.id NOT IN (SELECT unnest(p_session_ids))
      UNION ALL
      SELECT project.avatar FROM channels project
      WHERE project.account_id = p_account_id AND project.workspace_id = p_workspace_id
        AND project.avatar IS NOT NULL
      UNION ALL
      SELECT agent.avatar FROM agents agent
      WHERE agent.account_id = p_account_id AND agent.avatar IS NOT NULL
      UNION ALL
      SELECT proposal.avatar FROM slack_agent_proposals proposal
      WHERE proposal.account_id = p_account_id AND proposal.workspace_id = p_workspace_id
        AND proposal.avatar IS NOT NULL
      UNION ALL
      SELECT revision.body -> 'source' FROM knowledge_entries entry
      JOIN knowledge_entry_revisions revision
        ON revision.account_id = entry.account_id AND revision.entry_id = entry.id
      WHERE entry.account_id = p_account_id
        AND NOT (entry.scope = 'personal' AND entry.scope_subject_id = p_subject_id)
    ) source
    CROSS JOIN LATERAL jsonb_path_query(source.content, '$.** ? (@.type() == "string")')
      AS named(value));
  PERFORM set_config('opengeni.org_agents_v1', coalesce(previous_agents, ''), true);
  -- An unsent message is visible to its author alone, also for the owner. An
  -- application can let people in who are in neither membership table; those
  -- are known here by the files and chats they have.
  SELECT coalesce(array_agg(person.subject_id), '{}') INTO authors FROM (
    SELECT member.subject_id FROM organization_memberships member
    WHERE member.account_id = p_account_id
    UNION SELECT member.subject_id FROM workspace_memberships member
    WHERE member.account_id = p_account_id AND member.workspace_id = p_workspace_id
    UNION SELECT file.owner_subject_id FROM files file
    WHERE file.account_id = p_account_id AND file.workspace_id = p_workspace_id
    UNION SELECT creator.subject_id FROM sessions chat
    CROSS JOIN LATERAL (VALUES (chat.created_by_subject_id), (chat.owner_subject_id))
      AS creator(subject_id)
    WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
  ) person
  WHERE person.subject_id <> p_subject_id;
  FOREACH author IN ARRAY authors LOOP
    PERFORM set_config('opengeni.subject_id', author, true);
    SELECT coalesce(array_agg(candidate.id), '{}') INTO draft_files
    FROM unnest(p_file_ids) AS candidate(id)
    WHERE candidate.id::text IN (
      SELECT lower(attachment.value ->> 'fileId') FROM (
        SELECT draft.resources FROM composer_drafts draft
        WHERE draft.account_id = p_account_id AND draft.workspace_id = p_workspace_id
          AND draft.subject_id = author
        UNION ALL
        SELECT draft.resources FROM new_session_drafts draft
        WHERE draft.account_id = p_account_id AND draft.workspace_id = p_workspace_id
          AND draft.subject_id = author
      ) unsent
      CROSS JOIN LATERAL jsonb_path_query(unsent.resources, '$[*]') AS attachment(value));
    named_files := named_files || draft_files;
  END LOOP;
  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
  RETURN named_files;
END 
$function$;

-- What goes and what stays, for the preview and for a claim.
CREATE OR REPLACE FUNCTION opengeni_private.retention_counts_v1(
  p_account_id uuid, p_membership_id uuid)
RETURNS TABLE(resource_count integer, object_count integer, resources jsonb, kept jsonb)
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous_access jsonb;
  member_subject text;
BEGIN
  SELECT membership.subject_id INTO member_subject FROM organization_memberships membership
  WHERE membership.account_id = p_account_id AND membership.id = p_membership_id;
  previous_access := opengeni_private.retention_access_open_v1(p_account_id, member_subject);
  resources := opengeni_private.retention_remaining_v1(p_account_id, p_membership_id);
  SELECT coalesce(sum(amount.value::integer), 0)::integer INTO resource_count
  FROM jsonb_each_text(resources) amount
  WHERE amount.key NOT IN ('files', 'personalWorkspaces');
  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', stays.resource_kind,
    'reason', stays.kept_because, 'count', stays.amount)
    ORDER BY stays.resource_kind, stays.kept_because), '[]') INTO kept
  FROM (
    SELECT own.resource_kind, own.kept_because, count(*)::integer AS amount
    FROM opengeni_private.retention_own_content_v1(p_account_id, p_membership_id, member_subject) own
    WHERE own.kept_because IS NOT NULL
    GROUP BY own.resource_kind, own.kept_because
  ) stays;
  SELECT count(*)::integer INTO object_count
  FROM opengeni_private.organization_retention_object_candidates(p_account_id, p_membership_id);
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  RETURN NEXT;
END $function$;

CREATE OR REPLACE FUNCTION opengeni_private.retention_add_counts_v1(p_one jsonb, p_other jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT coalesce(jsonb_object_agg(added.key, added.amount), '{}') FROM (
    SELECT entry.key, sum(entry.value::integer)::integer AS amount FROM (
      SELECT * FROM jsonb_each_text(p_one) UNION ALL SELECT * FROM jsonb_each_text(p_other)
    ) entry GROUP BY entry.key
  ) added
$function$;

-- One step of the files, outside the Personal workspace. A file of a document
-- goes at the end, together with the document. Returns how many went: none
-- when what is left is little enough to go at the end.
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_files_v1(
  p_account_id uuid, p_membership_id uuid, p_operation_id uuid, p_object_bucket text,
  p_file_ids uuid[], p_limit integer)
RETURNS integer LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  personal_workspace uuid :=
    opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id);
  previous_workspace text := current_setting('opengeni.workspace_id', true);
  here uuid;
  part uuid[];
  going uuid[];
  other_bucket boolean;
  deleted integer := 0;
  changed_rows integer;
BEGIN
  IF cardinality(p_file_ids) <= p_limit THEN RETURN 0; END IF;
  SELECT coalesce(array_agg(own.id), '{}') INTO part FROM (
    SELECT file.id FROM files file
    WHERE file.account_id = p_account_id AND file.id IN (SELECT unnest(p_file_ids))
      AND file.workspace_id IS DISTINCT FROM personal_workspace
      AND NOT EXISTS (SELECT 1 FROM documents document WHERE document.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM document_chunks chunk WHERE chunk.file_id = file.id)
    ORDER BY file.workspace_id, file.id LIMIT p_limit
  ) own;
  IF cardinality(part) = 0 THEN RETURN 0; END IF;
  FOR here IN SELECT DISTINCT file.workspace_id FROM files file
    WHERE file.account_id = p_account_id AND file.id IN (SELECT unnest(part)) ORDER BY 1
  LOOP
    PERFORM set_config('opengeni.workspace_id', here::text, true);
    PERFORM 1 FROM files file
    WHERE file.workspace_id = here AND file.id IN (SELECT unnest(part))
    ORDER BY file.id FOR UPDATE;
  END LOOP;
  -- The list again, now that these are locked: somebody can have started to
  -- use one meanwhile.
  WITH listed AS MATERIALIZED (
    SELECT candidate.* FROM opengeni_private.organization_retention_file_candidates(
      p_account_id, p_membership_id) candidate
    WHERE candidate.file_id IN (SELECT unnest(part))
  ), obligations AS (
    INSERT INTO organization_user_retention_object_obligations (
      account_id, membership_id, object_kind, source_id, object_bucket, object_key,
      prepared_operation_id, object_key_hash
    )
    SELECT p_account_id, p_membership_id, 'file', listed.file_id::text, p_object_bucket,
      listed.object_key, p_operation_id,
      encode(sha256(convert_to(listed.object_key, 'UTF8')), 'hex')
    FROM listed ON CONFLICT DO NOTHING
  )
  SELECT coalesce(array_agg(listed.file_id), '{}'),
    coalesce(bool_or(listed.object_bucket IS DISTINCT FROM p_object_bucket), false)
  INTO going, other_bucket FROM listed;
  IF other_bucket THEN
    RAISE EXCEPTION 'retention file bucket differs from configured object storage'
      USING ERRCODE = '55000';
  END IF;
  FOR here IN SELECT DISTINCT file.workspace_id FROM files file
    WHERE file.account_id = p_account_id AND file.id IN (SELECT unnest(going)) ORDER BY 1
  LOOP
    PERFORM set_config('opengeni.workspace_id', here::text, true);
    PERFORM opengeni_private.retention_release_media_v1(here, going);
    DELETE FROM files file WHERE file.workspace_id = here AND file.id IN (SELECT unnest(going));
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    deleted := deleted + changed_rows;
  END LOOP;
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
  RETURN deleted;
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;

DO $privileges$
DECLARE
  routine text;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'retention_shared_uses_v1(uuid,uuid,uuid,text)',
    'retention_own_content_v1(uuid,uuid,text)',
    'retention_app_parts_v1(jsonb,jsonb)',
    'retention_own_objects_v1(uuid,uuid,uuid[],uuid[],uuid[],uuid[])',
    'retention_note_own_objects_v1(uuid,uuid,uuid,uuid,text,text,uuid)',
    'retention_delete_own_app_v1(uuid,uuid,uuid,text,uuid,text,uuid)',
    'retention_delete_own_editable_v1(uuid,uuid,uuid,text,uuid,text,uuid)',
    'retention_delete_own_recording_v1(uuid,uuid,uuid,text,uuid,text,uuid)',
    'retention_delete_own_chat_v1(uuid,uuid,uuid,uuid,text,uuid,boolean)',
    'retention_delete_own_content_v1(uuid,uuid,text,uuid,text,integer)',
    'retention_release_media_v1(uuid,uuid[])',
    'retention_files_named_v1(uuid,uuid,text,uuid[],uuid[])',
    'retention_counts_v1(uuid,uuid)',
    'retention_add_counts_v1(jsonb,jsonb)',
    'retention_delete_own_files_v1(uuid,uuid,uuid,text,uuid[],integer)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine);
  END LOOP;
END $privileges$;

-- And the routines that call them. Only the text that changes is named, so an
-- edit another migration made to the same routine stays.
DO $edits$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      (1, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$  previous_subject text := current_setting('opengeni.subject_id', true);
BEGIN
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
$old$, $new$  previous_subject text := current_setting('opengeni.subject_id', true);
  -- 2221: the chats and editable artifacts that go too, so that a file only
  -- they use goes with them.
  previous_attachments text := current_setting('opengeni.session_variable_set_attachments_v1', true);
  previous_read_through text := current_setting('opengeni.file_read_through_session_v1', true);
  going_roots uuid[];
  going_sessions uuid[] := '{}';
  going_artifacts text[];
  going_place uuid;
BEGIN
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  PERFORM set_config('opengeni.session_variable_set_attachments_v1', '1', true);
  PERFORM set_config('opengeni.file_read_through_session_v1', '1', true);
$new$),
      (2, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$  -- 2171: and the member's Only me files. One that is read through a chat
  -- belongs to that chat.
  owned_files := owned_files || ARRAY(SELECT file.id FROM files file
    WHERE file.account_id = p_account_id
      AND file.private_owner_subject_ids = ARRAY[member_subject]
      AND file.read_through_session_id IS NULL);
$old$, $new$  SELECT coalesce(array_agg(own.resource_id) FILTER (WHERE own.resource_kind = 'chats'), '{}'),
    coalesce(array_agg(replace(own.resource_id::text, '-', ''))
      FILTER (WHERE own.resource_kind = 'editableArtifacts'), '{}')
  INTO going_roots, going_artifacts
  FROM opengeni_private.retention_own_content_v1(p_account_id, p_membership_id, member_subject) own
  WHERE own.kept_because IS NULL;
  FOR going_place IN SELECT workspace.id FROM workspaces workspace
    WHERE workspace.account_id = p_account_id AND cardinality(going_roots) > 0
    ORDER BY workspace.id
  LOOP
    PERFORM set_config('opengeni.workspace_id', going_place::text, true);
    going_sessions := going_sessions || ARRAY(SELECT chat.id FROM sessions chat
      WHERE chat.workspace_id = going_place AND chat.root_session_id IN (SELECT unnest(going_roots)));
  END LOOP;
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
  -- 2171: and the member's Only me files. One that is read through a chat
  -- belongs to that chat, and goes when the chat does.
  owned_files := owned_files || ARRAY(SELECT file.id FROM files file
    WHERE file.account_id = p_account_id
      AND file.private_owner_subject_ids = ARRAY[member_subject]
      AND (file.read_through_session_id IS NULL
        OR file.read_through_session_id IN (SELECT unnest(going_sessions))
        OR NOT EXISTS (SELECT 1 FROM sessions chat WHERE chat.id = file.read_through_session_id)));
$new$),
      (3, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$FROM opengeni_private.session_file_attachments reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.sandbox_file_publications reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.slack_file_upload_operations reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
$old$, $new$FROM opengeni_private.session_file_attachments reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id
          AND reference.session_id NOT IN (SELECT unnest(going_sessions)))
      -- A chat that is gone already left the next ones without a chat. Of a
      -- file only the member could open, that is not a use.
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.sandbox_file_publications reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id
          AND CASE WHEN reference.source_session_id IS NULL
            THEN file.private_owner_subject_ids IS NULL
            ELSE reference.source_session_id NOT IN (SELECT unnest(going_sessions)) END)
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.slack_file_upload_operations reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id
          AND reference.session_id NOT IN (SELECT unnest(going_sessions)))
$new$),
      (4, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$FROM editable_artifact_blob_refs reference
        WHERE reference.source_file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM generated_image_artifacts reference
        WHERE reference.artifact_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM generated_video_artifacts reference
        WHERE reference.primary_file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM retained_screenshot_artifacts reference
        WHERE reference.artifact_id = file.id)
$old$, $new$FROM editable_artifact_blob_refs reference
        WHERE reference.source_file_id = file.id
          AND reference.artifact_id NOT IN (SELECT unnest(going_artifacts)))
      AND NOT EXISTS (SELECT 1 FROM generated_image_artifacts reference
        WHERE reference.artifact_id = file.id AND CASE WHEN reference.session_id IS NULL
          THEN file.private_owner_subject_ids IS NULL
          ELSE reference.session_id NOT IN (SELECT unnest(going_sessions)) END)
      AND NOT EXISTS (SELECT 1 FROM generated_video_artifacts reference
        WHERE reference.primary_file_id = file.id AND CASE WHEN reference.session_id IS NULL
          THEN file.private_owner_subject_ids IS NULL
          ELSE reference.session_id NOT IN (SELECT unnest(going_sessions)) END)
      AND NOT EXISTS (SELECT 1 FROM retained_screenshot_artifacts reference
        WHERE reference.artifact_id = file.id AND CASE WHEN reference.session_id IS NULL
          THEN file.private_owner_subject_ids IS NULL
          ELSE reference.session_id NOT IN (SELECT unnest(going_sessions)) END)
$new$),
      (5, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$        p_account_id, shared_workspace, member_subject, unreferenced)))
$old$, $new$        p_account_id, shared_workspace, member_subject, unreferenced, going_sessions)))
$new$),
      (6, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
END$old$, $new$  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
  PERFORM set_config('opengeni.session_variable_set_attachments_v1',
    coalesce(previous_attachments, ''), true);
  PERFORM set_config('opengeni.file_read_through_session_v1',
    coalesce(previous_read_through, ''), true);
END$new$),
      (7, 'opengeni_private.organization_retention_object_candidates(uuid,uuid)', $old$  previous_workspace text := current_setting('opengeni.workspace_id', true);
BEGIN
$old$, $new$  previous_workspace text := current_setting('opengeni.workspace_id', true);
  previous_subject text := current_setting('opengeni.subject_id', true);
  previous_attachments text := current_setting('opengeni.session_variable_set_attachments_v1', true);
  own record;
BEGIN
$new$),
      (8, 'opengeni_private.organization_retention_object_candidates(uuid,uuid)', $old$  ORDER BY 1, 2;
$old$, $new$  ORDER BY 1, 2;
  -- 2221: and those of the member's own content in the other workspaces.
  FOR own IN
    SELECT listed.workspace_id AS place,
      coalesce(array_agg(listed.resource_id) FILTER (WHERE listed.resource_kind = 'apps'), '{}') AS apps,
      coalesce(array_agg(listed.resource_id) FILTER (WHERE listed.resource_kind = 'editableArtifacts'), '{}') AS artifacts,
      coalesce(array_agg(listed.resource_id) FILTER (WHERE listed.resource_kind = 'recordings'), '{}') AS recordings,
      coalesce(array_agg(listed.resource_id) FILTER (WHERE listed.resource_kind = 'chats'), '{}') AS chats
    FROM organization_memberships membership
    CROSS JOIN LATERAL opengeni_private.retention_own_content_v1(
      p_account_id, p_membership_id, membership.subject_id) listed
    WHERE membership.account_id = p_account_id AND membership.id = p_membership_id
      AND listed.kept_because IS NULL
    GROUP BY listed.workspace_id
  LOOP
    PERFORM set_config('opengeni.workspace_id', own.place::text, true);
    PERFORM set_config('opengeni.subject_id', '', true);
    PERFORM set_config('opengeni.session_variable_set_attachments_v1', '1', true);
    RETURN QUERY SELECT stored.object_kind, stored.source_id, NULL::text, stored.object_key
    FROM opengeni_private.retention_own_objects_v1(
      p_account_id, own.place, own.apps, own.artifacts, own.recordings, own.chats) stored;
  END LOOP;
  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
  PERFORM set_config('opengeni.session_variable_set_attachments_v1',
    coalesce(previous_attachments, ''), true);
$new$),
      (9, 'opengeni_private.retention_remaining_v1(uuid,uuid,uuid[])', $old$    GROUP BY owned.resource_kind
    UNION ALL
$old$, $new$    GROUP BY owned.resource_kind
    UNION ALL
    -- 2221: and the member's own content in the other workspaces.
    SELECT own.resource_kind, count(*)::integer
    FROM organization_memberships membership
    CROSS JOIN LATERAL opengeni_private.retention_own_content_v1(
      p_account_id, p_membership_id, membership.subject_id) own
    WHERE membership.account_id = p_account_id AND membership.id = p_membership_id
      AND own.kept_because IS NULL
    GROUP BY own.resource_kind
    UNION ALL
$new$),
      (10, 'preview_organization_retention_deletions(uuid,integer)', $old$    'objectCount', candidate.object_count
$old$, $new$    'objectCount', candidate.object_count,
    'resources', candidate.resources,
    'kept', candidate.kept
$new$),
      (11, 'preview_organization_retention_deletions(uuid,integer)', $old$      counts.resource_count,
$old$, $new$      counts.resource_count, counts.resources, counts.kept,
$new$),
      (12, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$  result_value jsonb;
BEGIN
$old$, $new$  result_value jsonb;
  own_step integer;
  own_result jsonb;
  own_taken jsonb;
BEGIN
$new$),
      (13, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$  ORDER BY authority.id FOR UPDATE;
  SELECT COALESCE(array_agg(candidate.file_id ORDER BY candidate.file_id), ARRAY[]::uuid[])
  INTO candidate_file_ids
  FROM opengeni_private.organization_retention_file_candidates(
    p_account_id, p_membership_id
  ) candidate;
$old$, $new$  ORDER BY authority.id FOR UPDATE;
  -- 2221: the member's own chats, recordings, editable artifacts and apps in
  -- the other workspaces. A caller that takes steps gets one of them here.
  own_step := nullif(current_setting('opengeni.retention_step_limit', true), '')::integer;
  own_result := opengeni_private.retention_delete_own_content_v1(p_account_id, p_membership_id,
    member.subject_id, p_operation_id, p_object_bucket, own_step);
  own_taken := opengeni_private.retention_add_counts_v1(
    coalesce(deletion.own_content_taken, '{}'), own_result -> 'taken');
  IF own_step IS NOT NULL THEN
    IF (own_result ->> 'left')::integer = 0 AND own_result -> 'busy' = '{}' THEN
      candidate_file_ids := ARRAY(SELECT candidate.file_id
        FROM opengeni_private.organization_retention_file_candidates(p_account_id, p_membership_id) candidate
        ORDER BY candidate.file_id);
      changed_rows := opengeni_private.retention_delete_own_files_v1(p_account_id, p_membership_id,
        p_operation_id, p_object_bucket, candidate_file_ids, own_step * 100);
    ELSE
      changed_rows := 0;
    END IF;
    IF changed_rows > 0 OR (own_result ->> 'left')::integer > 0 OR own_result -> 'busy' <> '{}' THEN
      IF changed_rows > 0 THEN
        own_result := pg_catalog.jsonb_set(own_result, '{taken,files}', to_jsonb(changed_rows));
        own_taken := opengeni_private.retention_add_counts_v1(
          own_taken, pg_catalog.jsonb_build_object('files', changed_rows));
      END IF;
      UPDATE organization_user_retention_deletions current_deletion
      SET own_content_taken = own_taken, updated_at = clock_timestamp(),
        claim_expires_at = clock_timestamp() + interval '15 minutes'
      WHERE current_deletion.account_id = p_account_id
        AND current_deletion.membership_id = p_membership_id
        AND current_deletion.claim_operation_id = p_operation_id;
      PERFORM opengeni_private.retention_access_close_v1(previous_access);
      RETURN pg_catalog.jsonb_build_object('organizationId', p_account_id,
        'membershipId', p_membership_id, 'operationId', p_operation_id,
        'outcome', 'in_progress') || (own_result - 'waiting');
    END IF;
  END IF;
  IF own_step IS NOT NULL AND (own_result ->> 'waiting')::integer > 0 THEN
    -- Chats copied into the Personal workspace, which goes in this step.
    own_result := opengeni_private.retention_delete_own_content_v1(p_account_id, p_membership_id,
      member.subject_id, p_operation_id, p_object_bucket, NULL);
    own_taken := opengeni_private.retention_add_counts_v1(own_taken, own_result -> 'taken');
    own_step := NULL;
  END IF;
  IF own_result -> 'busy' <> '{}' THEN
    RAISE EXCEPTION 'retention deletion left: %', own_result -> 'busy'
      USING ERRCODE = '55000', CONSTRAINT = 'retention_deletion_incomplete',
        HINT = 'Something still runs in it.';
  END IF;
  IF own_step IS NULL THEN
    SELECT COALESCE(array_agg(candidate.file_id ORDER BY candidate.file_id), ARRAY[]::uuid[])
    INTO candidate_file_ids
    FROM opengeni_private.organization_retention_file_candidates(
      p_account_id, p_membership_id
    ) candidate;
  END IF;
$new$),
      (14, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$    PERFORM pg_catalog.set_config('opengeni.workspace_id', current_workspace::text, true);
    DELETE FROM files file
    WHERE file.workspace_id = current_workspace AND file.id = ANY(candidate_file_ids);
$old$, $new$    PERFORM pg_catalog.set_config('opengeni.workspace_id', current_workspace::text, true);
    PERFORM opengeni_private.retention_release_media_v1(current_workspace, candidate_file_ids);
    DELETE FROM files file
    WHERE file.workspace_id = current_workspace AND file.id = ANY(candidate_file_ids);
$new$),
      (15, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$    'personalWorkspaces', deleted_workspace
  );
$old$, $new$    'personalWorkspaces', deleted_workspace,
    'chats', 0, 'recordings', 0, 'editableArtifacts', 0, 'apps', 0
  );
  counted := opengeni_private.retention_add_counts_v1(counted, own_taken);
$new$),
      (16, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$  SET database_result = result_value, database_finalized_at = clock_timestamp(),
$old$, $new$  SET database_result = result_value, database_finalized_at = clock_timestamp(),
    own_content_taken = NULL,
$new$),
      (17, 'list_organization_retention_deletion_objects(uuid,uuid,uuid,text,integer)', $old$DECLARE result jsonb;
BEGIN
$old$, $new$DECLARE
  result jsonb;
  app_place uuid;
  previous_workspace text := current_setting('opengeni.workspace_id', true);
BEGIN
$new$),
      (18, 'list_organization_retention_deletion_objects(uuid,uuid,uuid,text,integer)', $old$      WHERE blob.object_reference = obligation.object_key)
  ON CONFLICT DO NOTHING;
$old$, $new$      WHERE blob.object_reference = obligation.object_key)
  ON CONFLICT DO NOTHING;
  -- 2221: nor one that an app of the same workspace names again.
  FOR app_place IN
    SELECT DISTINCT split_part(obligation.source_id, ':', 2)::uuid
    FROM organization_user_retention_object_obligations obligation
    WHERE obligation.account_id = p_account_id AND obligation.membership_id = p_membership_id
      AND obligation.object_kind = 'workspace_artifact_version'
      AND obligation.source_id ~ '^(asset|server):[0-9a-f-]{36}:[0-9a-f]{64}$'
  LOOP
    PERFORM pg_catalog.set_config('opengeni.workspace_id', app_place::text, true);
    INSERT INTO organization_user_retention_object_deletion_receipts (
      account_id, membership_id, object_kind, source_id, object_bucket, operation_id
    )
    SELECT obligation.account_id, obligation.membership_id, obligation.object_kind,
      obligation.source_id, obligation.object_bucket, p_operation_id
    FROM organization_user_retention_object_obligations obligation
    WHERE obligation.account_id = p_account_id AND obligation.membership_id = p_membership_id
      AND obligation.object_kind = 'workspace_artifact_version'
      AND obligation.source_id IN (
        SELECT part.kind || ':' || app_place::text || ':' || part.sha256
        FROM workspace_artifact_versions version
        CROSS JOIN LATERAL opengeni_private.retention_app_parts_v1(
          version.asset_manifest, version.server_manifest) part
        WHERE version.workspace_id = app_place)
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
$new$),
      (19, 'opengeni_private.account_deletion_work_v1(text,jsonb)', $old$    PERFORM finalize_organization_retention_deletion(organization_value, membership_value, operation_value, configured_bucket);
    PERFORM set_config('opengeni.account_deletion_retention_request', '', true);
    PERFORM set_config('opengeni.account_deletion_file_inventory', '', true);
    RETURN NULL;
$old$, $new$    -- 2221: in steps, for a caller that asks for them.
    PERFORM set_config('opengeni.retention_step_limit', coalesce(p_args->>'stepLimit', ''), true);
    result_value := finalize_organization_retention_deletion(organization_value, membership_value, operation_value, configured_bucket);
    PERFORM set_config('opengeni.retention_step_limit', '', true);
    PERFORM set_config('opengeni.account_deletion_retention_request', '', true);
    PERFORM set_config('opengeni.account_deletion_file_inventory', '', true);
    RETURN CASE WHEN result_value->>'outcome' = 'in_progress' THEN result_value END;
$new$),
      -- What a scheduled run left in a chat, and what made an app, stay as
      -- evidence. The chats and apps of a member whose retention period has
      -- ended take theirs along.
      (20, 'fence_scheduled_occurrence_evidence_delete()', $old$      SELECT 1 FROM managed_accounts account_value WHERE account_value.id = OLD.account_id
    )
$old$, $new$      SELECT 1 FROM managed_accounts account_value WHERE account_value.id = OLD.account_id
    )
    -- 2221: the chat goes with a member whose retention period has ended.
    AND NOT (pg_trigger_depth() > 1
      AND opengeni_private.maintenance_claim_active(current_user::text, 'retention_deletion')
      AND NOT EXISTS (SELECT 1 FROM sessions chat WHERE chat.id = OLD.session_id))
$new$),
      (21, 'workspace_artifact_reject_history_mutation()', $old$    RETURN OLD;
  END IF;
$old$, $new$    RETURN OLD;
  END IF;
  -- 2221: the app goes with a member whose retention period has ended.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1
    AND opengeni_private.maintenance_claim_active(current_user::text, 'retention_deletion')
    AND NOT EXISTS (SELECT 1 FROM workspace_artifacts app WHERE app.id = OLD.artifact_id)
  THEN
    RETURN OLD;
  END IF;
$new$),
      (22, 'knowledge_retired_memory_read_only()', $old$    OR NOT EXISTS(SELECT 1 FROM managed_accounts WHERE id=OLD.account_id)) THEN RETURN OLD; END IF;
$old$, $new$    OR NOT EXISTS(SELECT 1 FROM managed_accounts WHERE id=OLD.account_id)) THEN RETURN OLD; END IF;
  -- 2221: a chat that is deleted takes its own memories, and leaves the others
  -- without the link to it.
  IF TG_OP='DELETE' AND pg_trigger_depth()>1 AND OLD.scope_session_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM sessions WHERE id=OLD.scope_session_id) THEN RETURN OLD; END IF;
  IF TG_OP='UPDATE' AND pg_trigger_depth()>1 AND OLD.created_by_session_id IS NOT NULL
    AND to_jsonb(NEW)=to_jsonb(OLD)||'{"created_by_session_id":null}'
    AND NOT EXISTS(SELECT 1 FROM sessions WHERE id=OLD.created_by_session_id) THEN RETURN NEW; END IF;
$new$)
    ) AS edits(ordinal, routine_name, old_text, new_text) ORDER BY ordinal
  LOOP
    routine := pg_catalog.to_regprocedure(CASE
      WHEN edit.routine_name LIKE 'opengeni_private.%' THEN edit.routine_name
      ELSE pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || edit.routine_name
    END);
    IF routine IS NULL THEN
      RAISE EXCEPTION '2221: % is missing', edit.routine_name USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.strpos(definition, edit.new_text) > 0;
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, edit.old_text, ''))
      <> pg_catalog.length(edit.old_text)
    THEN
      RAISE EXCEPTION '2221: % is not the routine this migration expects (edit %)',
        routine, edit.ordinal USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, edit.old_text, edit.new_text);
  END LOOP;
END
$edits$;
