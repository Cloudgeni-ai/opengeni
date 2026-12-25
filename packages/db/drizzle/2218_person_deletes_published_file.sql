-- deployment-mode: rolling
-- A person can delete a file that was published to Artifacts.
--
-- Documents and apps could be deleted, but a published file could not: its
-- row and its stored bytes stayed until the whole workspace was deleted.
--
-- delete_published_file_v1 deletes one, for the API, which first checks who may.
-- Before the row goes, it
--
--   1. refuses a file that isn't an ordinary published one (55000). A
--      generated image or video, a kept screenshot, a saved tool result and a
--      recording excerpt belong to the chat that made them;
--   2. refuses a file that something still uses (55006). Several of these
--      foreign keys cascade, and an attachment, an avatar, a Knowledge source
--      and a decision card's picture are only named in JSON, so without this
--      the chat, document, entry or card would silently lose the file. A chat
--      reads its attachments again for every model request;
--   3. takes away the file's pin, which has no foreign key;
--   4. records the stored object in workspace_deletion_cleanup_outbox, whose
--      retry pass removes it after the commit (1908, 2172).
--
-- It runs as its owner, because the person deleting the file may not see every
-- chat, draft and entry that uses it. They are told only that something does.
-- The previous release rejects a runtime grant on a definer it doesn't know, so
-- EXECUTE is withheld (DEFERRED_RUNTIME_PRIVATE_ROUTINES) until a later
-- migration grants it. Until then nobody is offered Delete on a file.

-- Point 2 asks retention_files_named_v1, which deleting a member's data also
-- uses. This is the function from 2125 with the same answer, but it no longer
-- collects every text of a workspace's chats, turns and schedules before it
-- compares them with the files. In a workspace with 35,000 chats that took many
-- seconds and hundreds of MB on disk, too long for a person who presses Delete.
-- Asking first whether a row names the one file also skips most of the work.
DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.retention_files_named_v1(
  p_account_id uuid, p_workspace_id uuid, p_subject_id text, p_file_ids uuid[])
RETURNS uuid[] LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
SET jit TO off
AS $function$
DECLARE
  named_files uuid[];
  draft_files uuid[];
  authors text[];
  author text;
  one_file text := CASE WHEN cardinality(p_file_ids) = 1 THEN p_file_ids[1]::text END;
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
      AS named(value)
    WHERE (one_file IS NULL
        OR strpos(lower(source.content::text COLLATE "C"), one_file) > 0)
      AND lower(named.value #>> '{}') = ANY (p_file_ids::text[]));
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
  $create$, pg_catalog.current_schema());
END $routines$;

DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE FUNCTION opengeni_private.delete_published_file_v1(
  p_account_id uuid, p_workspace_id uuid, p_file_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  target files%%ROWTYPE;
  previous_access jsonb;
  used_workspace uuid;
  in_use boolean := false;
BEGIN
  IF p_account_id IS DISTINCT FROM
      nullif(current_setting('opengeni.account_id', true), '')::uuid
    OR p_workspace_id IS DISTINCT FROM
      nullif(current_setting('opengeni.workspace_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'file deletion scope is invalid' USING ERRCODE = '42501';
  END IF;
  -- The lock keeps a new row from referring to the file until the commit.
  SELECT file.* INTO target FROM files file
  WHERE file.account_id = p_account_id AND file.workspace_id = p_workspace_id
    AND file.id = p_file_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- As nobody in particular: with a person set, the owner does not see a file
  -- in use in somebody else's private Slack thread.
  previous_access := opengeni_private.retention_access_open_v1(target.account_id, NULL);

  IF target.status <> 'ready' OR target.read_through_session_id IS NOT NULL
    OR target.object_key ~ '^workspaces/[^/]+/files/[^/]+/(retained|tool-results)/'
    OR NOT EXISTS (SELECT 1 FROM opengeni_private.sandbox_file_publications publication
      WHERE publication.account_id = target.account_id
        AND publication.workspace_id = target.workspace_id AND publication.file_id = target.id)
    OR EXISTS (SELECT 1 FROM generated_image_artifacts artifact WHERE artifact.artifact_id = target.id)
    OR EXISTS (SELECT 1 FROM generated_video_artifacts artifact WHERE artifact.primary_file_id = target.id)
    OR EXISTS (SELECT 1 FROM retained_screenshot_artifacts artifact WHERE artifact.artifact_id = target.id)
  THEN
    RAISE EXCEPTION 'file is not a published file a person can delete' USING ERRCODE = '55000';
  END IF;

  -- An Only me file also works in its owner's Personal workspace and in the
  -- workspaces they turned it on for, so it can be in use there too.
  FOR used_workspace IN
    SELECT target.workspace_id
    UNION
    SELECT member.personal_workspace_id FROM organization_memberships member
    WHERE member.account_id = target.account_id AND member.personal_workspace_id IS NOT NULL
      AND member.subject_id = ANY(target.private_owner_subject_ids)
    UNION
    SELECT member.workspace_id FROM workspace_memberships member
    WHERE member.account_id = target.account_id
      AND member.subject_id = ANY(target.private_owner_subject_ids)
      AND (target.reach_workspace_ids IS NULL OR member.workspace_id = ANY(target.reach_workspace_ids))
  LOOP
    PERFORM set_config('opengeni.workspace_id', used_workspace::text, true);
    in_use := EXISTS (SELECT 1 FROM documents reference WHERE reference.file_id = target.id)
      OR EXISTS (SELECT 1 FROM document_chunks reference WHERE reference.file_id = target.id)
      OR EXISTS (SELECT 1 FROM opengeni_private.session_file_attachments reference
        WHERE reference.account_id = target.account_id AND reference.file_id = target.id)
      -- A file already handed over to Slack is Slack's own copy.
      OR EXISTS (SELECT 1 FROM opengeni_private.slack_file_upload_operations reference
        WHERE reference.account_id = target.account_id AND reference.file_id = target.id
          AND reference.phase <> 'completed')
      OR EXISTS (SELECT 1 FROM browser_session_retained_downloads reference
        WHERE reference.account_id = target.account_id AND reference.workspace_id = used_workspace
          AND reference.file_id = target.id)
      OR EXISTS (SELECT 1 FROM editable_artifact_blob_refs reference
        WHERE reference.source_file_id = target.id)
      OR EXISTS (SELECT 1 FROM knowledge_entries reference
        WHERE reference.account_id = target.account_id
          AND target.id IN (reference.prepared_file_id, reference.access_file_id))
      -- A card that can still be answered shows its pictures. An assumed one can.
      OR EXISTS (SELECT 1 FROM decision_cards card
        CROSS JOIN LATERAL jsonb_path_query(card.content, '$.**.fileId') AS picture(value)
        WHERE card.account_id = target.account_id AND card.workspace_id = used_workspace
          AND card.state NOT IN ('answered', 'withdrawn')
          AND lower(picture.value #>> '{}') = target.id::text)
      OR target.id = ANY(opengeni_private.retention_files_named_v1(
        target.account_id, used_workspace, '', ARRAY[target.id]));
    EXIT WHEN in_use;
  END LOOP;
  IF in_use THEN
    RAISE EXCEPTION 'file is still in use' USING ERRCODE = '55006';
  END IF;

  PERFORM set_config('opengeni.workspace_id', target.workspace_id::text, true);
  DELETE FROM opengeni_private.artifact_catalog_pins pin
  WHERE pin.account_id = target.account_id AND pin.workspace_id = target.workspace_id
    AND pin.kind IN ('file', 'image') AND pin.artifact_id = target.id::text;
  INSERT INTO workspace_deletion_cleanup_outbox (account_id, workspace_id, kind, target_key, bucket)
  VALUES (target.account_id, target.workspace_id, 'object', target.object_key, target.bucket)
  ON CONFLICT (workspace_id, kind, target_key) DO NOTHING;
  PERFORM opengeni_private.retention_access_close_v1(previous_access);
  DELETE FROM files file
  WHERE file.workspace_id = target.workspace_id AND file.id = target.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'file could not be deleted' USING ERRCODE = '42501';
  END IF;
  RETURN true;
END $function$;
  $create$, pg_catalog.current_schema());
END $routines$;
REVOKE ALL ON FUNCTION opengeni_private.delete_published_file_v1(uuid, uuid, uuid) FROM PUBLIC;
