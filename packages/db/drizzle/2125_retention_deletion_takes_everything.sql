-- deployment-mode: rolling
-- Deletion after the retention period takes everything the member owned, and
-- does not report success while any of it is left.
--
-- It ran as the database owner with nothing opened, so an owner without
-- BYPASSRLS did not see the rows, skipped them, and finished: private files and
-- documents, connections with their stored credential, sandbox environments,
-- machines and chats' captures, with their stored files. Under either owner it
-- also left vaults and several kinds of stored file, erased a file or an object
-- that somebody else still used, and stopped with a foreign key error for a
-- connection a turn had used or a subscription that had been used.
--
--   * One list says what the member owns and one says which stored objects go
--     with a workspace. The preview, the deletion, the check afterwards and
--     account deletion all read them, so they can't disagree.
--   * The routines hold the access they need while they read and delete, and
--     drop it before they return. An exception rolls it back with them.
--   * A subscription is emptied and kept, as when its owner disconnects it.
--   * After deleting, the same lists are read again. If anything is left the
--     deletion fails with constraint name retention_deletion_incomplete, the
--     transaction is undone, and a new run starts again. The same check stands
--     before a deletion is completed, for one an earlier release finalized.
--
-- The public routines keep their signature and their result, with one new
-- count for vaults. CREATE OR REPLACE keeps their owner and grants.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
SELECT 'retention_deletion', pg_catalog.format('%s:%I.%I', kind, current_schema(), relation)
FROM (VALUES ('visibility', 'files'), ('visibility', 'sessions'))
  AS needed(kind, relation)
ON CONFLICT DO NOTHING;

DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
-- What the routines below may see while they work for one member. Each part
-- admits the owner to rows it can't see without BYPASSRLS; the acting subject
-- opens the member's own rows. An owner with BYPASSRLS sees them all anyway.
CREATE FUNCTION opengeni_private.retention_access_open_v1(p_account_id uuid, p_subject_id text)
RETURNS jsonb LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous jsonb := pg_catalog.jsonb_build_object(
    'workspace', current_setting('opengeni.workspace_id', true),
    'subject', current_setting('opengeni.subject_id', true),
    'fileOwner', current_setting('opengeni.private_file_owner', true),
    'review', current_setting('opengeni.console_review', true));
BEGIN
  INSERT INTO opengeni_private.organization_tenancy_inventory_capabilities
    (backend_pid, transaction_id)
  VALUES (pg_backend_pid(), pg_current_xact_id()) ON CONFLICT DO NOTHING;
  previous := previous || pg_catalog.jsonb_build_object('inventory', FOUND);
  INSERT INTO opengeni_private.google_drive_object_acl_runtime_capabilities
    (backend_pid, transaction_id, capability_kind)
  VALUES (pg_backend_pid(), pg_current_xact_id(), 'authorize') ON CONFLICT DO NOTHING;
  previous := previous || pg_catalog.jsonb_build_object('objectAcl', FOUND);
  PERFORM opengeni_private.vault_capability_open('write');
  previous := previous || pg_catalog.jsonb_build_object(
    'claim', opengeni_private.maintenance_claim_open('retention_deletion'));
  PERFORM set_config('opengeni.subject_id', coalesce(p_subject_id, ''), true);
  PERFORM set_config('opengeni.private_file_owner', coalesce(p_subject_id, ''), true);
  PERFORM set_config('opengeni.console_review', 'on', true);
  RETURN previous;
END $function$;

CREATE FUNCTION opengeni_private.retention_access_close_v1(p_previous jsonb)
RETURNS void LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
BEGIN
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = (p_previous ->> 'claim')::uuid;
  PERFORM opengeni_private.vault_capability_close();
  DELETE FROM opengeni_private.google_drive_object_acl_runtime_capabilities capability
  WHERE (p_previous ->> 'objectAcl')::boolean AND capability.capability_kind = 'authorize'
    AND capability.backend_pid = pg_backend_pid()
    AND capability.transaction_id = pg_current_xact_id();
  DELETE FROM opengeni_private.organization_tenancy_inventory_capabilities capability
  WHERE (p_previous ->> 'inventory')::boolean AND capability.backend_pid = pg_backend_pid()
    AND capability.transaction_id = pg_current_xact_id();
  PERFORM set_config('opengeni.workspace_id', coalesce(p_previous ->> 'workspace', ''), true);
  PERFORM set_config('opengeni.subject_id', coalesce(p_previous ->> 'subject', ''), true);
  PERFORM set_config('opengeni.private_file_owner', coalesce(p_previous ->> 'fileOwner', ''), true);
  PERFORM set_config('opengeni.console_review', coalesce(p_previous ->> 'review', ''), true);
END $function$;

-- The member's Personal workspace, also after a deletion cleared it from the
-- membership: the claim of that deletion names it.
CREATE FUNCTION opengeni_private.retention_personal_workspace_v1(p_account_id uuid, p_membership_id uuid)
RETURNS uuid LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  SELECT coalesce(
    (SELECT membership.personal_workspace_id FROM organization_memberships membership
      WHERE membership.account_id = p_account_id AND membership.id = p_membership_id),
    (SELECT (event.result ->> 'personalWorkspaceId')::uuid
      FROM organization_user_retention_deletion_events event
      WHERE event.account_id = p_account_id AND event.membership_id = p_membership_id
        AND event.kind = 'claimed' AND event.result ->> 'personalWorkspaceId' IS NOT NULL
      ORDER BY event.created_at DESC LIMIT 1))
$function$;

-- Everything the member owns outside the rows that go with the Personal
-- workspace. The preview, the deletion and the check afterwards read this one
-- list. A machine is kept as a revoked row and a subscription as an empty one,
-- so each is listed until it is that.
CREATE FUNCTION opengeni_private.retention_owned_resources_v1(
  p_account_id uuid, p_membership_id uuid, p_subject_id text)
RETURNS TABLE(resource_kind text, resource_id uuid, workspace_id uuid, file_id uuid) LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  WITH owned_connections AS MATERIALIZED (
    SELECT resource.id, resource.workspace_id FROM connections resource
    WHERE resource.account_id = p_account_id
      AND (resource.owner_organization_membership_id = p_membership_id
        OR (resource.authority_scope = 'legacy_user' AND resource.subject_id = p_subject_id))
  )
  SELECT 'documents', resource.id, resource.workspace_id, resource.file_id FROM documents resource
  WHERE resource.account_id = p_account_id
    AND (resource.owner_organization_membership_id = p_membership_id
      OR (resource.authority_kind = 'personal' AND resource.owner_organization_membership_id IS NULL
        AND resource.authority_subject_id = p_subject_id))
  UNION ALL
  SELECT 'connections', resource.id, resource.workspace_id, NULL::uuid FROM owned_connections resource
  UNION ALL
  -- A vault synced through the member's connection can't be read without it.
  SELECT 'vaults', resource.id, resource.workspace_id, NULL::uuid FROM vaults resource
  WHERE resource.account_id = p_account_id
    AND (resource.owner_organization_membership_id = p_membership_id
      OR resource.provider_connection_id IN (SELECT owned.id FROM owned_connections owned))
  UNION ALL
  SELECT 'rigs', resource.id, resource.workspace_id, NULL::uuid FROM rigs resource
  WHERE resource.account_id = p_account_id
    AND resource.owner_organization_membership_id = p_membership_id
  UNION ALL
  SELECT 'connectedMachines', resource.id, resource.workspace_id, NULL::uuid FROM enrollments resource
  WHERE resource.account_id = p_account_id
    AND resource.owner_organization_membership_id = p_membership_id
    AND (resource.status <> 'revoked' OR resource.connection_instance_id IS NOT NULL
      OR resource.desktop_unavailable_reason IS NOT NULL)
  UNION ALL
  SELECT 'subscriptionConnections', resource.id, NULL::uuid, NULL::uuid
  FROM subscription_connections resource
  WHERE resource.account_id = p_account_id
    AND resource.owner_organization_membership_id = p_membership_id
    AND (resource.disconnected_at IS NULL OR resource.credential_encrypted <> ''
      OR resource.provider_account_id IS NOT NULL OR resource.account_email IS NOT NULL
      OR resource.label IS NOT NULL OR resource.provider_subject_id IS NOT NULL
      OR resource.provider_state <> '{}'::jsonb)
$function$;

-- Every stored object that goes with a workspace, files aside: those have rows
-- of their own to choose from. Both erasers read it, so an object column added
-- here reaches retention and account deletion alike. The caller has set
-- opengeni.workspace_id to this workspace.
CREATE FUNCTION opengeni_private.workspace_stored_objects_v1(p_account_id uuid, p_workspace_id uuid)
RETURNS TABLE(object_kind text, source_id text, object_key text) LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  SELECT DISTINCT ON (source.object_key) source.object_kind, source.source_id, source.object_key
  FROM (
    SELECT 'session_recording'::text AS object_kind, recording.id::text AS source_id,
      recording.storage_key AS object_key
    FROM session_recordings recording
    WHERE recording.account_id = p_account_id AND recording.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'browser_state_artifact', artifact.id::text, artifact.object_key
    FROM browser_state_artifacts artifact
    WHERE artifact.account_id = p_account_id AND artifact.workspace_id = p_workspace_id
      AND artifact.state <> 'deleted'
    UNION ALL
    SELECT 'browser_state_upload', upload.id::text, upload.object_key
    FROM browser_state_uploads upload
    WHERE upload.account_id = p_account_id AND upload.workspace_id = p_workspace_id
      AND upload.state <> 'deleted'
    UNION ALL
    SELECT 'video_staging_reference', reference.operation_id::text || ':' || reference.ordinal::text,
      reference.staging_object_key
    FROM video_generation_references reference
    WHERE reference.account_id = p_account_id AND reference.workspace_id = p_workspace_id
      AND reference.cleaned_at IS NULL
    UNION ALL
    SELECT 'workspace_artifact_version', version.id::text, version.content_key
    FROM workspace_artifact_versions version
    WHERE version.account_id = p_account_id AND version.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'workspace_artifact_version', version.id::text || ':source', version.source_key
    FROM workspace_artifact_versions version
    WHERE version.account_id = p_account_id AND version.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'workspace_artifact_version', manifest.kind || ':' || (entry.value ->> 'sha256'),
      'workspaces/' || p_workspace_id::text || manifest.folder || (entry.value ->> 'sha256')
    FROM workspace_artifact_versions version
    CROSS JOIN LATERAL (VALUES
      ('asset', '/workspace-artifacts/assets/', version.asset_manifest),
      ('server', '/app-server-files/', version.server_manifest)
    ) AS manifest(kind, folder, content)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(manifest.content -> 'files') = 'array'
        THEN manifest.content -> 'files' ELSE '[]'::jsonb END) AS entry(value)
    WHERE version.account_id = p_account_id AND version.workspace_id = p_workspace_id
      AND entry.value ->> 'sha256' ~ '^[0-9a-f]{64}$'
    UNION ALL
    -- An upload names its objects by its id, before and after publishing.
    SELECT 'workspace_artifact_version', 'upload:' || upload.id::text || ':' || part.ordinality::text,
      'workspaces/' || p_workspace_id::text || '/workspace-artifacts/'
        || replace(part.path, '*', upload.id::text)
    FROM workspace_artifact_uploads upload
    CROSS JOIN LATERAL unnest(ARRAY[
      'uploads/*/index.html', 'uploads/*/source.json', 'uploads/*/assets.json',
      'uploads/*/server.json', 'blobs/*.html', 'sources/*.json', 'asset-manifests/*.json',
      'app-server-manifests/*.json'
    ]) WITH ORDINALITY AS part(path, ordinality)
    WHERE upload.account_id = p_account_id AND upload.workspace_id = p_workspace_id
    UNION ALL
    -- These keys are named by content alone, so another workspace that stored
    -- the same bytes reads the same object. The last one to go takes it.
    SELECT 'editable_artifact_blob', blob.artifact_id || ':' || blob.id, blob.object_reference
    FROM editable_artifact_blob_refs blob
    WHERE blob.account_id = p_account_id AND blob.workspace_id = p_workspace_id
      AND NOT EXISTS (
        SELECT 1 FROM editable_artifact_blob_refs other
        WHERE other.object_reference = blob.object_reference
          AND other.workspace_id <> p_workspace_id)
    UNION ALL
    SELECT 'workspace_capture_manifest', capture.id::text, capture.manifest_key
    FROM workspace_captures capture
    WHERE capture.account_id = p_account_id AND capture.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'workspace_capture_tree_index', capture.id::text, capture.tree_index_key
    FROM workspace_captures capture
    WHERE capture.account_id = p_account_id AND capture.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'workspace_capture_blob', capture.id::text || ':' || blob.ordinality::text,
      blob.value #>> '{}'
    FROM workspace_captures capture
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(capture.blob_keys) = 'array'
        THEN capture.blob_keys ELSE '[]'::jsonb END) WITH ORDINALITY AS blob(value, ordinality)
    WHERE capture.account_id = p_account_id AND capture.workspace_id = p_workspace_id
      AND jsonb_typeof(blob.value) = 'string'
    UNION ALL
    SELECT 'site_file', stored.id::text, stored.object_key FROM site_data_files stored
    WHERE stored.account_id = p_account_id AND stored.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'site_sql', site.site_id::text, site.site_id::text FROM site_sql_databases site
    WHERE site.account_id = p_account_id AND site.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'recording_chunk',
      chunk.recording_id::text || ':' || chunk.track_number || ':' || chunk.chunk_number,
      chunk.object_key
    FROM recording_chunks chunk
    WHERE chunk.account_id = p_account_id AND chunk.workspace_id = p_workspace_id
    UNION ALL
    -- The same objects a deleted recording takes with it.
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
    WHERE track.account_id = p_account_id AND track.workspace_id = p_workspace_id
      AND prepared.stored
    UNION ALL
    SELECT 'recording_image', image.recording_id::text || ':' || image.id, image.object_key
    FROM recording_images image
    WHERE image.account_id = p_account_id AND image.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'app_package_export', export.object_key, export.object_key FROM app_package_exports export
    WHERE export.account_id = p_account_id AND export.workspace_id = p_workspace_id
    UNION ALL
    SELECT 'file', 'feedback:' || feedback.id::text || ':' || shot.ordinality::text,
      shot.value ->> 'objectKey'
    FROM feedback_submissions feedback
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(feedback.screenshots) = 'array'
        THEN feedback.screenshots ELSE '[]'::jsonb END) WITH ORDINALITY AS shot(value, ordinality)
    WHERE feedback.account_id = p_account_id AND feedback.workspace_id = p_workspace_id
  ) source
  WHERE nullif(source.object_key, '') IS NOT NULL
  ORDER BY source.object_key, source.object_kind, source.source_id
$function$;

-- Which of these files a shared workspace still names without a foreign key.
-- Attachments, avatars and Knowledge sources are kept as JSON, so any text in
-- these columns that is exactly a file's id counts, whoever wrote it, except
-- the member's own unsent messages and personal Knowledge: those go with them.
-- It reads whole columns, and only for files nothing else refers to.
CREATE FUNCTION opengeni_private.retention_files_named_v1(
  p_account_id uuid, p_workspace_id uuid, p_subject_id text, p_file_ids uuid[])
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
        AND chat.resources <> '[]'
      UNION ALL
      SELECT turn.resources FROM session_turns turn
      WHERE turn.account_id = p_account_id AND turn.workspace_id = p_workspace_id
        AND turn.resources <> '[]'
      UNION ALL
      -- An imported chat names its files in its messages alone.
      SELECT event.payload FROM sessions chat
      JOIN session_events event
        ON event.workspace_id = chat.workspace_id AND event.session_id = chat.id
      WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
        AND chat.imported_archive_import_id IS NOT NULL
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
      UNION ALL
      -- Any image of the workspace can be an avatar, not only a generated one.
      SELECT chat.avatar FROM sessions chat
      WHERE chat.account_id = p_account_id AND chat.workspace_id = p_workspace_id
        AND chat.avatar IS NOT NULL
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
END $function$;

-- Which stored files go. In the Personal workspace every file does, except
-- another person's private one. In a shared workspace only a file of the
-- member's own documents does, only when the member uploaded it, and only while
-- nothing else refers to it. One without a recorded uploader stays.
CREATE OR REPLACE FUNCTION opengeni_private.organization_retention_file_candidates(
  p_account_id uuid, p_membership_id uuid)
RETURNS TABLE(file_id uuid, object_bucket text, object_key text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  member_subject text;
  personal_workspace uuid;
  shared_workspace uuid;
  owned_documents uuid[];
  owned_files uuid[];
  unreferenced uuid[];
  previous_workspace text := current_setting('opengeni.workspace_id', true);
  previous_subject text := current_setting('opengeni.subject_id', true);
BEGIN
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  SELECT membership.subject_id INTO member_subject FROM organization_memberships membership
  WHERE membership.account_id = p_account_id AND membership.id = p_membership_id;
  IF NOT FOUND THEN RETURN; END IF;
  personal_workspace := opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id);
  SELECT coalesce(array_agg(owned.resource_id), '{}'), coalesce(array_agg(DISTINCT owned.file_id), '{}')
  INTO owned_documents, owned_files
  FROM opengeni_private.retention_owned_resources_v1(p_account_id, p_membership_id, member_subject) owned
  WHERE owned.resource_kind = 'documents';

  PERFORM set_config('opengeni.workspace_id', coalesce(personal_workspace::text, ''), true);
  RETURN QUERY SELECT file.id, file.bucket, file.object_key FROM files file
  WHERE file.account_id = p_account_id AND file.workspace_id = personal_workspace
    AND (file.private_owner_subject_ids IS NULL
      OR file.private_owner_subject_ids <@ ARRAY[member_subject])
  ORDER BY file.id;

  -- As nobody in particular: with a person set, the owner does not see a file
  -- in use in somebody else's private Slack thread.
  PERFORM set_config('opengeni.subject_id', '', true);
  FOR shared_workspace IN
    SELECT DISTINCT file.workspace_id FROM files file
    WHERE file.account_id = p_account_id AND file.id = ANY(owned_files)
      AND file.workspace_id IS DISTINCT FROM personal_workspace
    ORDER BY file.workspace_id
  LOOP
    PERFORM set_config('opengeni.workspace_id', shared_workspace::text, true);
    SELECT array_agg(file.id) INTO unreferenced FROM files file
    WHERE file.account_id = p_account_id AND file.workspace_id = shared_workspace
      AND file.id = ANY(owned_files)
      AND file.owner_subject_id = member_subject
      AND (file.private_owner_subject_ids IS NULL
        OR file.private_owner_subject_ids <@ ARRAY[member_subject])
      AND NOT EXISTS (SELECT 1 FROM documents reference
        WHERE reference.file_id = file.id AND reference.id <> ALL(owned_documents))
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.session_file_attachments reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.sandbox_file_publications reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM opengeni_private.slack_file_upload_operations reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM browser_session_retained_downloads reference
        WHERE reference.account_id = p_account_id AND reference.workspace_id = shared_workspace
          AND reference.file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM editable_artifact_blob_refs reference
        WHERE reference.source_file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM generated_image_artifacts reference
        WHERE reference.artifact_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM generated_video_artifacts reference
        WHERE reference.primary_file_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM retained_screenshot_artifacts reference
        WHERE reference.artifact_id = file.id)
      AND NOT EXISTS (SELECT 1 FROM knowledge_document_versions reference
        WHERE reference.file_id = file.id AND NOT (reference.scope_kind = 'personal'
          AND reference.scope_subject_id = member_subject))
      AND NOT EXISTS (SELECT 1 FROM knowledge_entries reference
        WHERE file.id IN (reference.prepared_file_id, reference.access_file_id)
          AND reference.account_id = p_account_id
          AND NOT (reference.scope = 'personal' AND reference.scope_subject_id = member_subject));
    CONTINUE WHEN unreferenced IS NULL;
    RETURN QUERY SELECT file.id, file.bucket, file.object_key FROM files file
    WHERE file.account_id = p_account_id AND file.workspace_id = shared_workspace
      AND file.id = ANY(unreferenced)
      AND file.id <> ALL(opengeni_private.retention_files_named_v1(
        p_account_id, shared_workspace, member_subject, unreferenced))
    ORDER BY file.id;
  END LOOP;
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
  PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
END $function$;

CREATE OR REPLACE FUNCTION opengeni_private.organization_retention_object_candidates(
  p_account_id uuid, p_membership_id uuid)
RETURNS TABLE(object_kind text, source_id text, object_bucket text, object_key text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  personal_workspace uuid;
  previous_workspace text := current_setting('opengeni.workspace_id', true);
BEGIN
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  personal_workspace := opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id);
  PERFORM set_config('opengeni.workspace_id', coalesce(personal_workspace::text, ''), true);
  RETURN QUERY
  SELECT 'file'::text, candidate.file_id::text, candidate.object_bucket, candidate.object_key
  FROM opengeni_private.organization_retention_file_candidates(p_account_id, p_membership_id) candidate
  UNION ALL
  SELECT stored.object_kind, stored.source_id, NULL::text, stored.object_key
  FROM opengeni_private.workspace_stored_objects_v1(p_account_id, personal_workspace) stored
  ORDER BY 1, 2;
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
END $function$;

-- What is still there of all that the deletion should have taken, by kind.
-- An empty object means nothing. The caller holds the access above.
CREATE FUNCTION opengeni_private.retention_remaining_v1(
  p_account_id uuid, p_membership_id uuid, p_file_ids uuid[] DEFAULT '{}')
RETURNS jsonb LANGUAGE sql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
  SELECT coalesce(jsonb_object_agg(remaining.kind, remaining.amount), '{}'::jsonb)
  FROM (
    SELECT owned.resource_kind AS kind, count(*)::integer AS amount
    FROM organization_memberships membership
    CROSS JOIN LATERAL opengeni_private.retention_owned_resources_v1(
      p_account_id, p_membership_id, membership.subject_id) owned
    WHERE membership.account_id = p_account_id AND membership.id = p_membership_id
    GROUP BY owned.resource_kind
    UNION ALL
    SELECT 'files', count(*)::integer FROM (
      SELECT candidate.file_id FROM opengeni_private.organization_retention_file_candidates(
        p_account_id, p_membership_id) candidate
      UNION SELECT file.id FROM files file
      WHERE file.account_id = p_account_id AND file.id = ANY(p_file_ids)
    ) file
    UNION ALL
    SELECT 'personalWorkspaces', count(*)::integer FROM workspaces workspace
    WHERE workspace.account_id = p_account_id
      AND workspace.id = opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id)
  ) remaining
  WHERE remaining.amount > 0
$function$;

-- The numbers the preview and the claim show, from the lists the deletion uses.
CREATE FUNCTION opengeni_private.retention_counts_v1(p_account_id uuid, p_membership_id uuid)
RETURNS TABLE(resource_count integer, object_count integer) LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous_access jsonb;
BEGIN
  previous_access := opengeni_private.retention_access_open_v1(p_account_id, (
    SELECT membership.subject_id FROM organization_memberships membership
    WHERE membership.account_id = p_account_id AND membership.id = p_membership_id));
  SELECT coalesce(sum(amount.value::integer), 0)::integer INTO resource_count
  FROM jsonb_each_text(opengeni_private.retention_remaining_v1(p_account_id, p_membership_id)) amount
  WHERE amount.key NOT IN ('files', 'personalWorkspaces');
  SELECT count(*)::integer INTO object_count
  FROM opengeni_private.organization_retention_object_candidates(p_account_id, p_membership_id);
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  RETURN NEXT;
END $function$;

CREATE OR REPLACE FUNCTION finalize_organization_retention_deletion(p_account_id uuid, p_membership_id uuid, p_operation_id uuid, p_object_bucket text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$L, 'opengeni_private', 'pg_temp'
AS $function$
DECLARE
  member organization_memberships%%ROWTYPE;
  deletion organization_user_retention_deletions%%ROWTYPE;
  prior_event organization_user_retention_deletion_events%%ROWTYPE;
  unsupported_kind text;
  candidate_file_ids uuid[];
  other_bucket boolean;
  deleted_documents integer := 0;
  deleted_files integer := 0;
  deleted_vaults integer := 0;
  deleted_rigs integer := 0;
  deleted_connections integer := 0;
  emptied_subscriptions integer := 0;
  tombstoned_machines integer := 0;
  deleted_workspace integer := 0;
  changed_rows integer;
  object_count integer := 0;
  locked_personal_workspace_id uuid;
  personal_workspace uuid;
  previous_access jsonb;
  owned_documents uuid[];
  owned_connections uuid[];
  owned_vaults uuid[];
  owned_rigs uuid[];
  owned_machines uuid[];
  owned_subscriptions uuid[];
  owned_workspaces uuid[];
  current_workspace uuid;
  subscription_row record;
  remaining jsonb;
  counted jsonb;
  result_value jsonb;
BEGIN
  IF nullif(p_object_bucket, '') IS NULL
    OR octet_length(convert_to(p_object_bucket, 'UTF8')) > 1024
  THEN
    RAISE EXCEPTION 'invalid retention object bucket' USING ERRCODE = '22023';
  END IF;
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  PERFORM acquire_organization_session_tenancy_fences(
    p_account_id
  );
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('organization-retention:' || p_operation_id::text, 0)
  );
  SELECT * INTO prior_event FROM organization_user_retention_deletion_events event
  WHERE event.account_id = p_account_id AND event.operation_id = p_operation_id
    AND event.kind = 'completed';
  IF FOUND THEN
    IF prior_event.membership_id IS DISTINCT FROM p_membership_id THEN
      RAISE EXCEPTION 'retention completion operation id belongs to another membership'
        USING ERRCODE = '23505';
    END IF;
    SELECT candidate.database_result INTO result_value
    FROM organization_user_retention_deletions candidate
    WHERE candidate.account_id = p_account_id
      AND candidate.membership_id = p_membership_id;
    IF NOT FOUND
      OR result_value ->> 'objectBucket' IS DISTINCT FROM p_object_bucket
    THEN
      RAISE EXCEPTION 'retention completion operation id has different frozen input'
        USING ERRCODE = '23505';
    END IF;
    RETURN result_value;
  END IF;
  SELECT * INTO member FROM organization_memberships membership
  WHERE membership.account_id = p_account_id AND membership.id = p_membership_id;
  IF NOT FOUND OR member.status <> 'revoked'
    OR member.personal_retention_until IS NULL
    OR member.personal_retention_until > clock_timestamp()
  THEN RAISE EXCEPTION 'retention membership is not eligible' USING ERRCODE = '42501'; END IF;
  locked_personal_workspace_id := member.personal_workspace_id;
  IF locked_personal_workspace_id IS NOT NULL THEN
    PERFORM 1 FROM workspaces workspace
    WHERE workspace.account_id = p_account_id
      AND workspace.id = locked_personal_workspace_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'retention personal workspace is missing' USING ERRCODE = '40001';
    END IF;
  END IF;
  SELECT * INTO member FROM organization_memberships membership
  WHERE membership.account_id = p_account_id AND membership.id = p_membership_id
  FOR UPDATE;
  IF NOT FOUND OR member.status <> 'revoked'
    OR member.personal_retention_until IS NULL
    OR member.personal_retention_until > clock_timestamp()
    OR member.personal_workspace_id IS DISTINCT FROM locked_personal_workspace_id
  THEN RAISE EXCEPTION 'retention membership changed during finalization'
    USING ERRCODE = '40001'; END IF;
  SELECT * INTO deletion FROM organization_user_retention_deletions candidate
  WHERE candidate.account_id = p_account_id AND candidate.membership_id = p_membership_id
  FOR UPDATE;
  IF NOT FOUND OR deletion.state <> 'claimed'
    OR deletion.claim_operation_id <> p_operation_id
    OR deletion.claim_expires_at <= clock_timestamp()
  THEN RAISE EXCEPTION 'retention deletion claim is stale' USING ERRCODE = '40001'; END IF;
  IF deletion.retention_until IS DISTINCT FROM member.personal_retention_until THEN
    RAISE EXCEPTION 'retention deadline changed after claim' USING ERRCODE = '40001';
  END IF;
  IF deletion.database_finalized_at IS NOT NULL THEN
    IF deletion.database_result ->> 'objectBucket' IS DISTINCT FROM p_object_bucket
      OR EXISTS (
        SELECT 1 FROM organization_user_retention_object_obligations obligation
        WHERE obligation.account_id = p_account_id
          AND obligation.membership_id = p_membership_id
          AND obligation.object_bucket <> p_object_bucket
      )
    THEN
      RAISE EXCEPTION 'retention object bucket changed after database finalization'
        USING ERRCODE = '40001';
    END IF;
  END IF;
  personal_workspace := opengeni_private.retention_personal_workspace_v1(p_account_id, p_membership_id);
  previous_access := opengeni_private.retention_access_open_v1(p_account_id, member.subject_id);
  IF deletion.database_finalized_at IS NOT NULL
    AND opengeni_private.retention_remaining_v1(p_account_id, p_membership_id) = '{}'::jsonb
  THEN
    PERFORM opengeni_private.retention_access_close_v1(previous_access);
    RETURN pg_catalog.jsonb_set(
      deletion.database_result,
      '{operationId}',
      pg_catalog.to_jsonb(p_operation_id::text),
      false
    );
  END IF;
  -- From here a deletion that an earlier run finalized but did not finish is
  -- done again: every step takes only what is still there.
  PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(personal_workspace::text, ''), true);
  -- A document of the workspace itself goes with it. One that belongs to the
  -- organization or to another person must be moved first.
  IF EXISTS (
    SELECT 1 FROM documents document
    WHERE document.account_id = p_account_id
      AND document.workspace_id = personal_workspace
      AND (
        document.authority_kind = 'organization'
        OR (document.authority_kind = 'personal'
          AND document.owner_organization_membership_id IS DISTINCT FROM p_membership_id
          AND (document.owner_organization_membership_id IS NOT NULL
            OR document.authority_subject_id IS DISTINCT FROM member.subject_id))
      )
  ) THEN
    RAISE EXCEPTION 'personal workspace contains retained external document authority'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM workspace_captures capture
    WHERE capture.account_id = p_account_id
      AND capture.workspace_id = personal_workspace
      AND (
        pg_catalog.jsonb_typeof(capture.blob_keys) <> 'array'
        OR CASE WHEN pg_catalog.jsonb_typeof(capture.blob_keys) = 'array' THEN EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_array_elements(capture.blob_keys) blob(value)
            WHERE pg_catalog.jsonb_typeof(blob.value) <> 'string'
              OR octet_length(convert_to(blob.value #>> '{}', 'UTF8')) NOT BETWEEN 1 AND 4096
          ) ELSE false END
      )
  ) THEN
    RAISE EXCEPTION 'personal workspace contains malformed external object inventory'
      USING ERRCODE = '55000';
  END IF;
  SELECT authority.resource_kind INTO unsupported_kind
  FROM organization_user_resource_authorities authority
  WHERE authority.account_id = p_account_id
    AND authority.organization_membership_id = p_membership_id
    AND authority.resource_kind NOT IN (
      'claude_subscription', 'codex_subscription', 'connected_machine', 'connection', 'document',
      'rig', 'subscription_connection', 'variable_set', 'vault', 'xai_subscription'
    )
  ORDER BY authority.resource_kind LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'unsupported retained resource kind: %%', unsupported_kind
      USING ERRCODE = '55000';
  END IF;
  PERFORM 1 FROM organization_user_resource_authorities authority
  WHERE authority.account_id = p_account_id
    AND authority.organization_membership_id = p_membership_id
  ORDER BY authority.id FOR UPDATE;
  SELECT COALESCE(array_agg(candidate.file_id ORDER BY candidate.file_id), ARRAY[]::uuid[])
  INTO candidate_file_ids
  FROM opengeni_private.organization_retention_file_candidates(
    p_account_id, p_membership_id
  ) candidate;
  FOR current_workspace IN
    SELECT DISTINCT file.workspace_id FROM files file
    WHERE file.account_id = p_account_id AND file.id = ANY(candidate_file_ids)
    ORDER BY file.workspace_id
  LOOP
    PERFORM pg_catalog.set_config('opengeni.workspace_id', current_workspace::text, true);
    PERFORM 1 FROM files file
    WHERE file.workspace_id = current_workspace AND file.id = ANY(candidate_file_ids)
    ORDER BY file.id FOR UPDATE;
  END LOOP;
  PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(personal_workspace::text, ''), true);
  -- Freeze every external-key source before materializing obligations. The
  -- workspace row above excludes new FK children; these row locks exclude key
  -- rotation while exact obligations are copied and the workspace is erased.
  PERFORM 1 FROM session_recordings recording
  WHERE recording.account_id = p_account_id
    AND recording.workspace_id = personal_workspace
  ORDER BY recording.id FOR UPDATE;
  PERFORM 1 FROM browser_state_artifacts artifact
  WHERE artifact.account_id = p_account_id
    AND artifact.workspace_id = personal_workspace
  ORDER BY artifact.id FOR UPDATE;
  PERFORM 1 FROM browser_state_uploads upload
  WHERE upload.account_id = p_account_id
    AND upload.workspace_id = personal_workspace
  ORDER BY upload.id FOR UPDATE;
  PERFORM 1 FROM video_generation_references reference
  WHERE reference.account_id = p_account_id
    AND reference.workspace_id = personal_workspace
  ORDER BY reference.operation_id, reference.ordinal FOR UPDATE;
  PERFORM 1 FROM workspace_artifact_versions version
  WHERE version.account_id = p_account_id
    AND version.workspace_id = personal_workspace
  ORDER BY version.id FOR UPDATE;
  PERFORM 1 FROM editable_artifact_blob_refs blob
  WHERE blob.account_id = p_account_id
    AND blob.workspace_id = personal_workspace
  ORDER BY blob.artifact_id, blob.id FOR UPDATE;
  PERFORM 1 FROM workspace_captures capture
  WHERE capture.account_id = p_account_id
    AND capture.workspace_id = personal_workspace
  ORDER BY capture.id FOR UPDATE;
  PERFORM 1 FROM site_data_files WHERE workspace_id = personal_workspace ORDER BY id FOR UPDATE;
  PERFORM 1 FROM site_sql_databases WHERE workspace_id = personal_workspace ORDER BY site_id FOR UPDATE;
  PERFORM 1 FROM recording_chunks WHERE workspace_id = personal_workspace ORDER BY recording_id, track_number, chunk_number FOR UPDATE;
  PERFORM 1 FROM recording_images WHERE workspace_id = personal_workspace ORDER BY recording_id, id FOR UPDATE;
  PERFORM 1 FROM recording_tracks WHERE workspace_id = personal_workspace ORDER BY recording_id, track_number FOR UPDATE;
  PERFORM 1 FROM workspace_artifact_uploads WHERE workspace_id = personal_workspace ORDER BY id FOR UPDATE;
  PERFORM 1 FROM app_package_exports WHERE workspace_id = personal_workspace ORDER BY object_key FOR UPDATE;
  -- The list again, now that the files are locked: somebody can have started to
  -- use one while this waited for it. Only files that are in both lists go, and
  -- exactly those whose object is listed here.
  WITH listed AS MATERIALIZED (
    SELECT candidate.object_kind, candidate.source_id, candidate.object_bucket,
      candidate.object_key,
      candidate.object_kind = 'file' AND candidate.source_id NOT LIKE 'feedback:%%' AS is_file
    FROM opengeni_private.organization_retention_object_candidates(
      p_account_id, p_membership_id
    ) candidate
  ), going AS MATERIALIZED (
    SELECT listed.* FROM listed
    WHERE NOT listed.is_file OR listed.source_id = ANY(candidate_file_ids::text[])
  ), obligations AS (
    INSERT INTO organization_user_retention_object_obligations (
      account_id, membership_id, object_kind, source_id, object_bucket, object_key,
      prepared_operation_id, object_key_hash
    )
    SELECT p_account_id, p_membership_id, going.object_kind,
      going.source_id, p_object_bucket, going.object_key, p_operation_id,
      encode(pg_catalog.sha256(pg_catalog.convert_to(going.object_key, 'UTF8')), 'hex')
    FROM going
    ON CONFLICT DO NOTHING
  )
  SELECT
    COALESCE(array_agg(going.source_id::uuid ORDER BY going.source_id)
      FILTER (WHERE going.is_file), ARRAY[]::uuid[]),
    COALESCE(bool_or(going.object_bucket IS DISTINCT FROM p_object_bucket)
      FILTER (WHERE going.is_file), false)
  INTO candidate_file_ids, other_bucket FROM going;
  IF other_bucket THEN
    RAISE EXCEPTION 'retention file bucket differs from configured object storage'
      USING ERRCODE = '55000';
  END IF;
  SELECT count(*)::integer INTO object_count
  FROM organization_user_retention_object_obligations obligation
  WHERE obligation.account_id = p_account_id AND obligation.membership_id = p_membership_id;

  SELECT
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'documents'), '{}'),
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'connections'), '{}'),
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'vaults'), '{}'),
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'rigs'), '{}'),
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'connectedMachines'), '{}'),
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'subscriptionConnections'), '{}'),
    coalesce(array_agg(DISTINCT owned.workspace_id ORDER BY owned.workspace_id)
      FILTER (WHERE owned.workspace_id IS NOT NULL), '{}')
  INTO owned_documents, owned_connections, owned_vaults, owned_rigs, owned_machines,
    owned_subscriptions, owned_workspaces
  FROM opengeni_private.retention_owned_resources_v1(
    p_account_id, p_membership_id, member.subject_id
  ) owned;

  -- What still points at the member's connections. Turns, usage and billing
  -- name a connection by its id and stay; only the authority a turn was given
  -- goes with the connection it was given for.
  IF cardinality(owned_connections) > 0 THEN
    FOR current_workspace IN
      SELECT workspace.id FROM workspaces workspace
      WHERE workspace.account_id = p_account_id ORDER BY workspace.id
    LOOP
      PERFORM pg_catalog.set_config('opengeni.workspace_id', current_workspace::text, true);
      DELETE FROM turn_connection_authority_snapshots snapshot
      WHERE snapshot.workspace_id = current_workspace
        AND snapshot.connection_id = ANY(owned_connections);
      UPDATE capability_facet_installations binding SET connection_id = NULL,
        status = 'needs_attention',
        attention_code = 'owner_retention_deleted',
        version = version + 1, updated_at = clock_timestamp()
      WHERE binding.workspace_id = current_workspace
        AND binding.connection_id = ANY(owned_connections);
      UPDATE integration_facet_bindings binding SET connection_id = NULL,
        status = 'needs_attention',
        last_error_code = 'owner_retention_deleted',
        version = version + 1, updated_at = clock_timestamp()
      WHERE binding.workspace_id = current_workspace
        AND binding.connection_id = ANY(owned_connections);
    END LOOP;
  END IF;
  DELETE FROM vaults resource WHERE resource.id = ANY(owned_vaults);
  GET DIAGNOSTICS deleted_vaults = ROW_COUNT;

  FOREACH current_workspace IN ARRAY owned_workspaces LOOP
    PERFORM pg_catalog.set_config('opengeni.workspace_id', current_workspace::text, true);
    DELETE FROM documents resource
    WHERE resource.workspace_id = current_workspace AND resource.id = ANY(owned_documents);
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    deleted_documents := deleted_documents + changed_rows;
    DELETE FROM connections resource
    WHERE resource.workspace_id = current_workspace AND resource.id = ANY(owned_connections);
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    deleted_connections := deleted_connections + changed_rows;
    DELETE FROM rigs resource
    WHERE resource.workspace_id = current_workspace AND resource.id = ANY(owned_rigs);
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    deleted_rigs := deleted_rigs + changed_rows;
    UPDATE enrollments resource SET status = 'revoked',
      revoked_at = COALESCE(resource.revoked_at, clock_timestamp()),
      generation = resource.generation + 1, connection_instance_id = NULL,
      connection_lease_expires_at = NULL, desktop_unavailable_reason = NULL,
      updated_at = clock_timestamp()
    WHERE resource.workspace_id = current_workspace AND resource.id = ANY(owned_machines);
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    tombstoned_machines := tombstoned_machines + changed_rows;
  END LOOP;
  FOR current_workspace IN
    SELECT DISTINCT file.workspace_id FROM files file
    WHERE file.account_id = p_account_id AND file.id = ANY(candidate_file_ids)
      AND file.workspace_id IS DISTINCT FROM personal_workspace
    ORDER BY file.workspace_id
  LOOP
    PERFORM pg_catalog.set_config('opengeni.workspace_id', current_workspace::text, true);
    DELETE FROM files file
    WHERE file.workspace_id = current_workspace AND file.id = ANY(candidate_file_ids);
  END LOOP;

  -- A subscription is emptied, as when its owner disconnects it, and never
  -- deleted: usage, limits and turns of the whole organization refer to it.
  FOR subscription_row IN
    SELECT resource.id, resource.provider FROM subscription_connections resource
    WHERE resource.id = ANY(owned_subscriptions) ORDER BY resource.id
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('subscription-refresh:' || subscription_row.id::text, 0)
    );
    PERFORM opengeni_subscription_internal.grant_subscription_core_owner_capability(
      subscription_row.provider, 'connection_owner', p_account_id, NULL,
      member.subject_id, subscription_row.id
    );
    DELETE FROM subscription_apps_designations designation
    WHERE designation.account_id = p_account_id AND designation.connection_id = subscription_row.id;
    UPDATE subscription_connections resource SET
      disconnected_at = COALESCE(resource.disconnected_at, clock_timestamp()),
      status = 'disabled', credential_encrypted = '', provider_account_id = NULL,
      provider_subject_id = NULL, account_email = NULL, label = NULL, expires_at = NULL,
      last_error = NULL, provider_state = '{}'::jsonb, allocator_enabled = false,
      updated_at = clock_timestamp()
    WHERE resource.id = subscription_row.id;
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    emptied_subscriptions := emptied_subscriptions + changed_rows;
    PERFORM opengeni_subscription_internal.drop_subscription_core_owner_capabilities(
      subscription_row.provider, p_account_id
    );
  END LOOP;

  UPDATE organization_user_resource_authorities authority
  SET status = 'revoked', revoked_at = COALESCE(authority.revoked_at, clock_timestamp()),
    generation = authority.generation + 1, updated_at = clock_timestamp()
  WHERE authority.account_id = p_account_id
    AND authority.organization_membership_id = p_membership_id
    AND authority.status <> 'revoked';
  UPDATE organization_memberships membership
  SET personal_workspace_id = NULL, updated_at = clock_timestamp()
  WHERE membership.account_id = p_account_id AND membership.id = p_membership_id;
  PERFORM pg_catalog.set_config('opengeni.workspace_id', coalesce(personal_workspace::text, ''), true);
  PERFORM opengeni_private.erase_editable_workspace_retention_v1(personal_workspace);
  DELETE FROM workspaces workspace
  WHERE workspace.account_id = p_account_id AND workspace.id = personal_workspace;
  GET DIAGNOSTICS deleted_workspace = ROW_COUNT;
  -- A private file does not go with its workspace. It goes after it, so that
  -- nothing in the workspace refers to it any more.
  DELETE FROM files file
  WHERE file.workspace_id = personal_workspace AND file.id = ANY(candidate_file_ids);

  -- The same lists again, with the same access: whatever one of the steps
  -- above could not reach stops the deletion here instead of passing for done.
  remaining := opengeni_private.retention_remaining_v1(
    p_account_id, p_membership_id, candidate_file_ids
  );
  IF remaining <> '{}'::jsonb THEN
    RAISE EXCEPTION 'retention deletion left: %%', remaining
      USING ERRCODE = '55000', CONSTRAINT = 'retention_deletion_incomplete';
  END IF;
  deleted_files := cardinality(candidate_file_ids);
  counted := pg_catalog.jsonb_build_object(
    'documents', deleted_documents, 'files', deleted_files, 'vaults', deleted_vaults,
    'variableSets', 0, 'rigs', deleted_rigs,
    'connections', deleted_connections, 'codexSubscriptions', 0,
    'xaiSubscriptions', 0, 'claudeSubscriptions', 0,
    'subscriptionConnections', emptied_subscriptions,
    'connectedMachinesTombstoned', tombstoned_machines,
    'personalWorkspaces', deleted_workspace
  );
  SELECT pg_catalog.jsonb_object_agg(entry.key, entry.value::integer
    + COALESCE((deletion.database_result -> 'deletedResources' ->> entry.key)::integer, 0))
  INTO counted FROM pg_catalog.jsonb_each_text(counted) entry;
  result_value := pg_catalog.jsonb_build_object(
    'organizationId', p_account_id,
    'membershipId', p_membership_id,
    'operationId', p_operation_id,
    'outcome', 'cleanup_pending',
    'objectBucket', p_object_bucket,
    'objectCount', object_count,
    'deletedResources', counted,
    'databaseFinalizedAt', clock_timestamp()
  );
  UPDATE organization_user_retention_deletions current_deletion
  SET database_result = result_value, database_finalized_at = clock_timestamp(),
    claim_expires_at = clock_timestamp() + interval '15 minutes',
    updated_at = clock_timestamp()
  WHERE current_deletion.account_id = p_account_id
    AND current_deletion.membership_id = p_membership_id
    AND current_deletion.claim_operation_id = p_operation_id;
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  RETURN result_value;
END
$function$;

CREATE OR REPLACE FUNCTION preview_organization_retention_deletions(p_account_id uuid, p_limit integer DEFAULT 25)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE result jsonb;
BEGIN
  IF p_account_id IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid retention preview input' USING ERRCODE = '22023';
  END IF;
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
  );
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'membershipId', candidate.id,
    'retentionUntil', candidate.personal_retention_until,
    'personalWorkspaceId', candidate.personal_workspace_id,
    'resourceCount', candidate.resource_count,
    'objectCount', candidate.object_count
  ) ORDER BY candidate.personal_retention_until, candidate.id), '[]'::jsonb)
  INTO result
  FROM (
    SELECT membership.id, membership.personal_retention_until,
      membership.personal_workspace_id,
      counts.resource_count,
      -- Objects the finalized deletion still has to erase, and any it has yet
      -- to list.
      counts.object_count + (
        SELECT count(*)::integer
        FROM organization_user_retention_object_obligations receipt
        WHERE receipt.account_id = p_account_id
          AND receipt.membership_id = membership.id
          AND NOT EXISTS (
            SELECT 1
            FROM organization_user_retention_object_deletion_receipts deleted
            WHERE deleted.account_id = receipt.account_id
              AND deleted.membership_id = receipt.membership_id
              AND deleted.object_kind = receipt.object_kind
              AND deleted.source_id = receipt.source_id
              AND deleted.object_bucket = receipt.object_bucket
          )
      ) AS object_count
    FROM (
      SELECT due.id, due.personal_retention_until, due.personal_workspace_id
      FROM organization_memberships due
      LEFT JOIN organization_user_retention_deletions deletion
        ON deletion.account_id = due.account_id
       AND deletion.membership_id = due.id
      WHERE due.account_id = p_account_id
        AND due.status = 'revoked'
        AND due.personal_retention_until IS NOT NULL
        AND due.personal_retention_until <= clock_timestamp()
        AND (deletion.state IS NULL OR deletion.state <> 'completed')
      ORDER BY due.personal_retention_until, due.id
      LIMIT p_limit
    ) membership
    CROSS JOIN LATERAL opengeni_private.retention_counts_v1(p_account_id, membership.id) counts
  ) candidate;
  RETURN result;
END
$function$;

CREATE OR REPLACE FUNCTION claim_organization_retention_deletion(p_account_id uuid, p_operation_id uuid, p_excluded_membership_ids uuid[] DEFAULT ARRAY[]::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  member organization_memberships%%ROWTYPE;
  deletion organization_user_retention_deletions%%ROWTYPE;
  prior_event organization_user_retention_deletion_events%%ROWTYPE;
  result_value jsonb;
  object_count integer;
  deleted_object_count integer;
BEGIN
  IF p_account_id IS NULL OR p_operation_id IS NULL
    OR p_excluded_membership_ids IS NULL
  THEN
    RAISE EXCEPTION 'invalid retention claim input' USING ERRCODE = '22023';
  END IF;
  IF coalesce(pg_catalog.array_length(p_excluded_membership_ids, 1), 0) > 100 THEN
    RAISE EXCEPTION 'too many excluded retention memberships' USING ERRCODE = '22023';
  END IF;
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('organization-retention:' || p_operation_id::text, 0)
  );
  SELECT * INTO prior_event
  FROM organization_user_retention_deletion_events event
  WHERE event.account_id = p_account_id AND event.operation_id = p_operation_id
  ORDER BY CASE event.kind WHEN 'failed' THEN 0 WHEN 'claimed' THEN 1 ELSE 2 END
  LIMIT 1;
  IF FOUND THEN
    IF prior_event.membership_id = ANY(p_excluded_membership_ids) THEN
      RAISE EXCEPTION 'retention operation replay conflicts with excluded membership'
        USING ERRCODE = '23505';
    END IF;
    IF prior_event.kind = 'failed' THEN
      RAISE EXCEPTION 'retention operation previously failed: %%', prior_event.reason_code
        USING ERRCODE = '55000';
    END IF;
    RETURN prior_event.result;
  END IF;
  IF EXISTS (
    SELECT 1 FROM organization_user_retention_deletion_events event
    WHERE event.operation_id = p_operation_id AND event.account_id <> p_account_id
  ) THEN
    RAISE EXCEPTION 'retention operation belongs to another organization'
      USING ERRCODE = '42501';
  END IF;

  SELECT membership.* INTO member
  FROM organization_memberships membership
  LEFT JOIN organization_user_retention_deletions current_deletion
    ON current_deletion.account_id = membership.account_id
   AND current_deletion.membership_id = membership.id
  WHERE membership.account_id = p_account_id
    AND NOT (membership.id = ANY(p_excluded_membership_ids))
    AND membership.id = coalesce(nullif(current_setting('opengeni.retention_target_membership', true), '')::uuid, membership.id)
    AND membership.status = 'revoked'
    AND membership.personal_retention_until IS NOT NULL
    AND membership.personal_retention_until <= clock_timestamp()
    AND (
      current_deletion.state IS NULL
      OR current_deletion.state = 'failed'
      OR (current_deletion.state = 'claimed'
        AND current_deletion.claim_expires_at <= clock_timestamp())
    )
  ORDER BY membership.personal_retention_until, membership.id
  FOR UPDATE OF membership SKIP LOCKED
  LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO organization_user_retention_deletions (
    account_id, membership_id, retention_until, state, claim_operation_id,
    claim_expires_at, attempt_count, updated_at
  ) VALUES (
    p_account_id, member.id, member.personal_retention_until, 'claimed',
    p_operation_id, clock_timestamp() + interval '15 minutes', 1, clock_timestamp()
  )
  ON CONFLICT (account_id, membership_id) DO UPDATE SET
    retention_until = EXCLUDED.retention_until,
    state = 'claimed',
    claim_operation_id = EXCLUDED.claim_operation_id,
    claim_expires_at = EXCLUDED.claim_expires_at,
    attempt_count = organization_user_retention_deletions.attempt_count + 1,
    result = NULL,
    completed_at = NULL,
    updated_at = clock_timestamp()
  RETURNING * INTO deletion;

  SELECT counts.object_count + (
    SELECT count(*)::integer FROM organization_user_retention_object_obligations receipt
    WHERE receipt.account_id = p_account_id AND receipt.membership_id = member.id
  ) INTO object_count
  FROM opengeni_private.retention_counts_v1(p_account_id, member.id) counts;
  SELECT count(*)::integer INTO deleted_object_count
  FROM organization_user_retention_object_deletion_receipts receipt
  WHERE receipt.account_id = p_account_id AND receipt.membership_id = member.id;
  result_value := pg_catalog.jsonb_build_object(
    'organizationId', p_account_id,
    'membershipId', member.id,
    'operationId', p_operation_id,
    'retentionUntil', member.personal_retention_until,
    'claimExpiresAt', deletion.claim_expires_at,
    'personalWorkspaceId', member.personal_workspace_id,
    'objectCount', object_count,
    'deletedObjectCount', deleted_object_count
  );
  INSERT INTO organization_user_retention_deletion_events (
    account_id, membership_id, operation_id, kind, result
  ) VALUES (p_account_id, member.id, p_operation_id, 'claimed', result_value);
  RETURN result_value;
END
$function$;

CREATE OR REPLACE FUNCTION list_organization_retention_deletion_objects(p_account_id uuid, p_membership_id uuid, p_operation_id uuid, p_object_bucket text, p_limit integer DEFAULT 100)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE result jsonb;
BEGIN
  IF nullif(p_object_bucket, '') IS NULL
    OR octet_length(convert_to(p_object_bucket, 'UTF8')) > 1024
  THEN
    RAISE EXCEPTION 'invalid retention object bucket' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid retention object page size' USING ERRCODE = '22023';
  END IF;
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
  );
  UPDATE organization_user_retention_deletions deletion
  SET claim_expires_at = clock_timestamp() + interval '15 minutes', updated_at = clock_timestamp()
  WHERE deletion.account_id = p_account_id
    AND deletion.membership_id = p_membership_id
    AND deletion.claim_operation_id = p_operation_id
    AND deletion.state = 'claimed'
    AND deletion.claim_expires_at > clock_timestamp()
    AND deletion.database_finalized_at IS NOT NULL
    AND deletion.database_result ->> 'objectBucket' = p_object_bucket;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retention deletion claim is stale' USING ERRCODE = '40001';
  END IF;
  -- An object named by content alone may have been stored again since by
  -- another workspace. It is theirs now, and this deletion is done with it.
  INSERT INTO organization_user_retention_object_deletion_receipts (
    account_id, membership_id, object_kind, source_id, object_bucket, operation_id
  )
  SELECT obligation.account_id, obligation.membership_id, obligation.object_kind,
    obligation.source_id, obligation.object_bucket, p_operation_id
  FROM organization_user_retention_object_obligations obligation
  WHERE obligation.account_id = p_account_id
    AND obligation.membership_id = p_membership_id
    AND obligation.object_kind = 'editable_artifact_blob'
    AND EXISTS (SELECT 1 FROM editable_artifact_blob_refs blob
      WHERE blob.object_reference = obligation.object_key)
  ON CONFLICT DO NOTHING;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'objectKind', candidate.object_kind,
    'sourceId', candidate.source_id,
    'objectBucket', candidate.object_bucket,
    'objectKey', candidate.object_key
  ) ORDER BY candidate.object_kind, candidate.source_id), '[]'::jsonb)
  INTO result
  FROM (
    SELECT receipt.object_kind, receipt.source_id, receipt.object_bucket, receipt.object_key
    FROM organization_user_retention_object_obligations receipt
    WHERE receipt.account_id = p_account_id
      AND receipt.membership_id = p_membership_id
      AND NOT EXISTS (
        SELECT 1
        FROM organization_user_retention_object_deletion_receipts deleted
        WHERE deleted.account_id = receipt.account_id
          AND deleted.membership_id = receipt.membership_id
          AND deleted.object_kind = receipt.object_kind
          AND deleted.source_id = receipt.source_id
          AND deleted.object_bucket = receipt.object_bucket
      )
    ORDER BY receipt.object_kind, receipt.source_id
    LIMIT p_limit
  ) candidate;
  RETURN result;
END
$function$;

CREATE OR REPLACE FUNCTION complete_organization_retention_deletion(p_account_id uuid, p_membership_id uuid, p_operation_id uuid, p_object_bucket text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  deletion organization_user_retention_deletions%%ROWTYPE;
  prior_event organization_user_retention_deletion_events%%ROWTYPE;
  result_value jsonb;
  object_count integer;
  previous_access jsonb;
  remaining jsonb;
BEGIN
  IF nullif(p_object_bucket, '') IS NULL
    OR octet_length(convert_to(p_object_bucket, 'UTF8')) > 1024
  THEN
    RAISE EXCEPTION 'invalid retention object bucket' USING ERRCODE = '22023';
  END IF;
  PERFORM opengeni_private.assert_organization_retention_account(p_account_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true
  );
  SELECT * INTO prior_event
  FROM organization_user_retention_deletion_events event
  WHERE event.account_id = p_account_id
    AND event.operation_id = p_operation_id
    AND event.kind = 'completed';
  IF FOUND THEN
    IF prior_event.membership_id IS DISTINCT FROM p_membership_id THEN
      RAISE EXCEPTION 'retention completion operation id belongs to another membership'
        USING ERRCODE = '23505';
    END IF;
    SELECT * INTO deletion
    FROM organization_user_retention_deletions candidate
    WHERE candidate.account_id = p_account_id
      AND candidate.membership_id = p_membership_id;
    IF NOT FOUND
      OR deletion.database_result ->> 'objectBucket' IS DISTINCT FROM p_object_bucket
    THEN
      RAISE EXCEPTION 'retention completion operation id has different frozen input'
        USING ERRCODE = '23505';
    END IF;
    RETURN prior_event.result;
  END IF;
  SELECT * INTO deletion
  FROM organization_user_retention_deletions candidate
  WHERE candidate.account_id = p_account_id
    AND candidate.membership_id = p_membership_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'retention deletion claim is stale' USING ERRCODE = '40001';
  END IF;
  -- A concurrent exact retry can miss the completed event before waiting on
  -- the deletion-row lock. Recheck under the lock so the loser returns the
  -- winner's immutable result instead of misclassifying completion as stale.
  SELECT * INTO prior_event
  FROM organization_user_retention_deletion_events event
  WHERE event.account_id = p_account_id
    AND event.operation_id = p_operation_id
    AND event.kind = 'completed';
  IF FOUND THEN
    IF prior_event.membership_id IS DISTINCT FROM p_membership_id
      OR deletion.database_result ->> 'objectBucket' IS DISTINCT FROM p_object_bucket
    THEN
      RAISE EXCEPTION 'retention completion operation id has different frozen input'
        USING ERRCODE = '23505';
    END IF;
    RETURN prior_event.result;
  END IF;
  IF deletion.state <> 'claimed'
    OR deletion.claim_operation_id <> p_operation_id
    OR deletion.claim_expires_at <= clock_timestamp()
    OR deletion.database_finalized_at IS NULL
    OR deletion.database_result ->> 'objectBucket' IS DISTINCT FROM p_object_bucket
  THEN
    RAISE EXCEPTION 'retention deletion claim is stale' USING ERRCODE = '40001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM organization_user_retention_object_obligations receipt
    WHERE receipt.account_id = p_account_id
      AND receipt.membership_id = p_membership_id
      AND NOT EXISTS (
        SELECT 1
        FROM organization_user_retention_object_deletion_receipts deleted
        WHERE deleted.account_id = receipt.account_id
          AND deleted.membership_id = receipt.membership_id
          AND deleted.object_kind = receipt.object_kind
          AND deleted.source_id = receipt.source_id
          AND deleted.object_bucket = receipt.object_bucket
      )
  ) THEN
    RAISE EXCEPTION 'retention object cleanup remains incomplete' USING ERRCODE = '55000';
  END IF;
  -- Also when the rows were deleted by a release that did not check.
  previous_access := opengeni_private.retention_access_open_v1(p_account_id, (
    SELECT membership.subject_id FROM organization_memberships membership
    WHERE membership.account_id = p_account_id AND membership.id = p_membership_id));
  remaining := opengeni_private.retention_remaining_v1(p_account_id, p_membership_id);
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  IF remaining <> '{}'::jsonb THEN
    RAISE EXCEPTION 'retention deletion left: %%', remaining
      USING ERRCODE = '55000', CONSTRAINT = 'retention_deletion_incomplete';
  END IF;
  SELECT count(*)::integer INTO object_count
  FROM organization_user_retention_object_obligations receipt
  WHERE receipt.account_id = p_account_id
    AND receipt.membership_id = p_membership_id;
  result_value := pg_catalog.jsonb_build_object(
    'organizationId', p_account_id,
    'membershipId', p_membership_id,
    'operationId', p_operation_id,
    'outcome', 'completed',
    'deletedResources', deletion.database_result -> 'deletedResources'
      || pg_catalog.jsonb_build_object('externalObjects', object_count),
    'completedAt', clock_timestamp()
  );
  UPDATE organization_user_retention_deletions current_deletion
  SET state = 'completed', result = result_value, completed_at = clock_timestamp(),
    claim_expires_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE current_deletion.account_id = p_account_id
    AND current_deletion.membership_id = p_membership_id
    AND current_deletion.claim_operation_id = p_operation_id;
  INSERT INTO organization_user_retention_deletion_events (
    account_id, membership_id, operation_id, kind, result
  ) VALUES (p_account_id, p_membership_id, p_operation_id, 'completed', result_value);
  RETURN result_value;
END
$function$;
$create$, current_schema());
END $routines$;

DO $private$
DECLARE routine regprocedure;
BEGIN
  FOR routine IN SELECT oid FROM pg_proc
    WHERE pronamespace = 'opengeni_private'::regnamespace AND proname IN (
      'retention_access_open_v1', 'retention_access_close_v1', 'retention_personal_workspace_v1',
      'retention_owned_resources_v1', 'workspace_stored_objects_v1', 'retention_files_named_v1',
      'retention_remaining_v1', 'retention_counts_v1')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine);
  END LOOP;
END $private$;

-- Account deletion takes its list of a workspace's stored objects from the
-- same function. Each replacement must match the routine exactly once, so a
-- routine another migration changed at the same place stops this one.
DO $account_deletion$
DECLARE
  edit record;
  routine regprocedure := 'opengeni_private.account_deletion_work_v1(text,jsonb)'::regprocedure;
  definition text := pg_catalog.pg_get_functiondef(routine);
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      (1, $old$
  configured_bucket text := nullif(p_args->>'bucket', '');
$old$, $new$
  configured_bucket text := nullif(p_args->>'bucket', '');
  previous_access jsonb;
$new$),
      (2, $old$
    PERFORM set_config('opengeni.account_deletion_file_inventory', workspace_value::text, true);
    PERFORM 1 FROM site_data_files$old$, $new$
    PERFORM set_config('opengeni.account_deletion_file_inventory', workspace_value::text, true);
    -- 2125: private chats and app chats hold objects too.
    previous_access := opengeni_private.retention_access_open_v1(organization_value, NULL);
    PERFORM 1 FROM site_data_files$new$),
      (3, $old$
        UNION ALL SELECT 'object', storage_key, configured_bucket FROM session_recordings WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', object_key, configured_bucket FROM recording_chunks WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', object_key, configured_bucket FROM browser_state_artifacts WHERE workspace_id = workspace_value AND state <> 'deleted'
        UNION ALL SELECT 'object', object_key, configured_bucket FROM browser_state_uploads WHERE workspace_id = workspace_value AND state <> 'deleted'
        UNION ALL SELECT 'object', staging_object_key, configured_bucket FROM video_generation_references WHERE workspace_id = workspace_value AND cleaned_at IS NULL
        UNION ALL SELECT 'object', content_key, configured_bucket FROM workspace_artifact_versions WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', object_reference, configured_bucket FROM editable_artifact_blob_refs WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', manifest_key, configured_bucket FROM workspace_captures WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', tree_index_key, configured_bucket FROM workspace_captures WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', blob, configured_bucket FROM workspace_captures CROSS JOIN LATERAL jsonb_array_elements_text(blob_keys) AS blob WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', object_key, configured_bucket FROM app_package_exports WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', object_key, configured_bucket FROM site_data_files WHERE workspace_id = workspace_value
        UNION ALL SELECT 'site_sql', site_id::text, NULL FROM site_sql_databases WHERE workspace_id = workspace_value
        UNION ALL SELECT 'object', object_key, configured_bucket FROM recording_images WHERE workspace_id = workspace_value
$old$, $new$
        UNION ALL SELECT CASE WHEN stored.object_kind = 'site_sql' THEN 'site_sql' ELSE 'object' END,
          stored.object_key, CASE WHEN stored.object_kind <> 'site_sql' THEN configured_bucket END
        FROM opengeni_private.workspace_stored_objects_v1(organization_value, workspace_value) stored
$new$),
      (4, $old$
    ) entries;
    PERFORM set_config('opengeni.account_deletion_file_inventory', '', true);
$old$, $new$
    ) entries;
    PERFORM opengeni_private.retention_access_close_v1(previous_access);
    PERFORM set_config('opengeni.account_deletion_file_inventory', '', true);
$new$),
      (5, $old$
    RETURN coalesce((SELECT jsonb_agg(value) FROM (SELECT value FROM jsonb_array_elements(row_value.workspace_cleanup->workspace_value::text->'items') LIMIT 10) batch), '[]'::jsonb);
$old$, $new$
    -- 2125: an object named by content alone may have been stored again since
    -- by another workspace. It is theirs now.
    SELECT coalesce(jsonb_agg(item.value ORDER BY item.ordinality), '[]'::jsonb) INTO result_value
    FROM jsonb_array_elements(row_value.workspace_cleanup->workspace_value::text->'items') WITH ORDINALITY AS item
    WHERE NOT EXISTS (SELECT FROM editable_artifact_blob_refs blob WHERE blob.object_reference = item.value->>'key');
    IF jsonb_array_length(result_value) < jsonb_array_length(row_value.workspace_cleanup->workspace_value::text->'items') THEN
      UPDATE account_deletion_requests SET workspace_cleanup = CASE WHEN jsonb_array_length(result_value) = 0
        THEN workspace_cleanup - workspace_value::text ELSE jsonb_set(workspace_cleanup, ARRAY[workspace_value::text, 'items'], result_value) END
        WHERE id = request_value;
    END IF;
    RETURN coalesce((SELECT jsonb_agg(value) FROM (SELECT value FROM jsonb_array_elements(result_value) LIMIT 10) batch), '[]'::jsonb);
$new$)
    ) AS edits(ordinal, old_text, new_text) ORDER BY ordinal
  LOOP
    IF (length(definition) - length(replace(definition, edit.old_text, '')))
      <> length(edit.old_text)
    THEN
      RAISE EXCEPTION '2125: % is not the routine this migration expects (edit %)',
        routine, edit.ordinal USING ERRCODE = '55000';
    END IF;
    definition := replace(definition, edit.old_text, edit.new_text);
  END LOOP;
  EXECUTE definition;
END $account_deletion$;
