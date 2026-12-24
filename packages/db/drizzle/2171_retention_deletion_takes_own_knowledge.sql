-- deployment-mode: rolling
-- Deletion after the retention period also takes what only the member could
-- read: their Only me Knowledge, their own Skills, their own instructions and
-- their own learning settings, in every workspace of the organization. And their
-- Only me files there, unless something else uses one.
--
-- They join the one list that the preview, the deletion and the check
-- afterwards read, so they are counted, taken and looked for alike. A shared
-- chat stays readable: it holds copies of what it used, not references.
--
-- The history of learning settings can't be changed. It now lets the database
-- owner delete the rows of the one person this deletion names, and nobody
-- else's.
--
-- A Skill that was replaced by one of the member's stays replaced, and its
-- history keeps who did it, when and why. Only the link to the deleted Skill is
-- emptied, so the check on that history allows a replacement without one.
--
-- A Personal workspace whose rows point at each other, such as Knowledge in a
-- collection, stopped the deletion with a foreign-key error. It no longer does.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $routines$
BEGIN
  EXECUTE pg_catalog.format($create$
-- The member's own instructions. Row security shows one workspace at a time.
CREATE OR REPLACE FUNCTION opengeni_private.retention_own_instructions_v1(
  p_account_id uuid, p_subject_id text)
RETURNS TABLE(id uuid, workspace_id uuid) LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous_workspace text := current_setting('opengeni.workspace_id', true);
  current_workspace uuid;
BEGIN
  FOR current_workspace IN
    SELECT workspace.id FROM workspaces workspace
    WHERE workspace.account_id = p_account_id ORDER BY workspace.id
  LOOP
    PERFORM set_config('opengeni.workspace_id', current_workspace::text, true);
    RETURN QUERY SELECT own.id, own.workspace_id FROM personal_instruction_revisions own
      WHERE own.account_id = p_account_id AND own.workspace_id = current_workspace
        AND own.subject_id = p_subject_id;
  END LOOP;
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
END $function$;

-- A Skill of the member's own, with its history, and the Skills of their
-- Personal workspace, which aren't counted. Where one was installed from a
-- source, the installation goes with it, unless something else owns that too.
-- A Skill replaces another only in the same place, and a replaced Skill never
-- moves. So whatever it replaced is where it is now or where it has been, and
-- its own history says where that is. Row security shows one place at a time.
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_skills_v1(
  p_account_id uuid, p_skill_ids uuid[], p_personal_workspace uuid)
RETURNS integer LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous_workspace text := current_setting('opengeni.workspace_id', true);
  previous_subject text := current_setting('opengeni.subject_id', true);
  current_workspace uuid;
  personal_skills uuid[];
  earlier_places jsonb;
  place jsonb;
  skill uuid;
  changed_rows integer;
  deleted integer := 0;
BEGIN
  PERFORM set_config('opengeni.workspace_id', coalesce(p_personal_workspace::text, ''), true);
  SELECT coalesce(array_agg(preference.id), '{}') INTO personal_skills
  FROM preference_registry_preferences preference
  WHERE preference.account_id = p_account_id AND preference.scope = 'workspace'
    AND preference.scope_workspace_id = p_personal_workspace;
  FOREACH skill IN ARRAY p_skill_ids || personal_skills LOOP
    PERFORM set_config('opengeni.skill_remove_head', skill::text, true);
    PERFORM set_config('opengeni.workspace_id', coalesce(p_personal_workspace::text, ''), true);
    SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object(
      'workspace', moved.old_workspace_id, 'subject', moved.old_subject_id)), '[]')
    INTO earlier_places FROM preference_registry_events moved
    WHERE moved.account_id = p_account_id AND moved.preference_id = skill
      AND moved.type = 'scope_changed';
    FOR place IN SELECT jsonb_array_elements(earlier_places) LOOP
      PERFORM set_config('opengeni.workspace_id', coalesce(place ->> 'workspace', ''), true);
      PERFORM set_config('opengeni.subject_id', coalesce(place ->> 'subject', ''), true);
      UPDATE preference_registry_preferences replaced SET superseded_by_preference_id = NULL
      WHERE replaced.account_id = p_account_id AND replaced.superseded_by_preference_id = skill;
      UPDATE preference_registry_events replacement SET related_preference_id = NULL
      WHERE replacement.account_id = p_account_id AND replacement.related_preference_id = skill;
    END LOOP;
    PERFORM set_config('opengeni.subject_id', coalesce(previous_subject, ''), true);
    FOR current_workspace IN
      SELECT workspace.id FROM workspaces workspace
      WHERE workspace.account_id = p_account_id ORDER BY workspace.id
    LOOP
      PERFORM set_config('opengeni.workspace_id', current_workspace::text, true);
      DELETE FROM capability_facet_installations installation USING skill_source_bindings binding
      WHERE binding.preference_id = skill AND binding.account_id = p_account_id
        AND binding.workspace_id = current_workspace
        AND installation.facet_id = binding.skill_facet_id
        AND installation.account_id = p_account_id
        AND installation.workspace_id = current_workspace
        AND NOT EXISTS (
          SELECT 1 FROM capability_component_owners owner
          WHERE owner.facet_installation_id = installation.id
            AND (owner.owner_kind <> 'direct' OR NOT owner.removable)
        );
      DELETE FROM company_brain_preference_proposal_receipts receipt
      WHERE receipt.account_id = p_account_id AND receipt.workspace_id = current_workspace
        AND receipt.preference_id = skill;
    END LOOP;
    PERFORM set_config('opengeni.workspace_id', coalesce(p_personal_workspace::text, ''), true);
    DELETE FROM preference_registry_preferences preference
    WHERE preference.id = skill AND preference.account_id = p_account_id;
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    IF skill = ANY(p_skill_ids) THEN deleted := deleted + changed_rows; END IF;
  END LOOP;
  PERFORM set_config('opengeni.skill_remove_head', '', true);
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace, ''), true);
  RETURN deleted;
END $function$;

REVOKE ALL ON FUNCTION opengeni_private.retention_own_instructions_v1(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.retention_delete_own_skills_v1(uuid, uuid[], uuid) FROM PUBLIC;
  $create$, pg_catalog.current_schema());
END $routines$;

-- A replaced Skill's history may now lack the Skill that replaced it. Every
-- earlier release writes it, and reads it as possibly empty.
DO $check$
DECLARE
  events regclass := pg_catalog.to_regclass(
    pg_catalog.quote_ident(pg_catalog.current_schema()) || '.preference_registry_events');
  old_text constant text := '(related_preference_id IS NOT NULL) AND ';
  definition text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(shape.oid) INTO STRICT definition
  FROM pg_catalog.pg_constraint shape
  WHERE shape.conrelid = events AND shape.conname = 'preference_registry_events_shape_chk';
  -- Already changed: running this file again changes nothing.
  IF pg_catalog.strpos(definition, old_text) = 0 THEN RETURN; END IF;
  IF pg_catalog.length(definition)
    - pg_catalog.length(pg_catalog.replace(definition, old_text, ''))
    <> pg_catalog.length(old_text)
  THEN
    RAISE EXCEPTION '2171: preference_registry_events_shape_chk is not the check this migration expects'
      USING ERRCODE = '55000';
  END IF;
  EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT preference_registry_events_shape_chk, '
    'ADD CONSTRAINT preference_registry_events_shape_chk %s',
    events, pg_catalog.replace(definition, old_text, ''));
END
$check$;

-- Each replacement must match its routine exactly once, so a routine another
-- migration changed at the same place stops this one instead of losing that
-- change. Owner, grants and pinned search_path stay as they are.
DO $edits$
DECLARE
  edit record;
  routine regprocedure;
  definition text;
BEGIN
  FOR edit IN
    SELECT * FROM (VALUES
      (1, 'knowledge_reject_history_mutation()', $old$  IF TG_OP='DELETE' AND pg_trigger_depth()>1 THEN RETURN OLD; END IF;
$old$, $new$  IF TG_OP='DELETE' AND pg_trigger_depth()>1 THEN RETURN OLD; END IF;
  -- 2171: the learning settings of a member whose retention period has ended.
  IF TG_OP='DELETE' AND TG_TABLE_NAME='agent_learning_revisions'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND to_jsonb(OLD)->>'account_id'=current_setting('opengeni.account_id',true)
    AND to_jsonb(OLD)->>'subject_id'=current_setting('opengeni.retention_delete_subject',true)
  THEN RETURN OLD; END IF;
$new$),
      (2, 'opengeni_private.retention_owned_resources_v1(uuid,uuid,text)', $old$      OR resource.label IS NOT NULL OR resource.provider_subject_id IS NOT NULL
      OR resource.provider_state <> '{}'::jsonb)
$old$, $new$      OR resource.label IS NOT NULL OR resource.provider_subject_id IS NOT NULL
      OR resource.provider_state <> '{}'::jsonb)
  UNION ALL
  -- 2171: what only the member could read.
  SELECT 'knowledge', own.id, NULL::uuid, NULL::uuid FROM knowledge_entries own
  WHERE own.account_id = p_account_id AND own.scope = 'personal'
    AND own.scope_subject_id = p_subject_id
  UNION ALL
  SELECT 'skills', own.id, NULL::uuid, NULL::uuid FROM preference_registry_preferences own
  WHERE own.account_id = p_account_id AND own.scope = 'user'
    AND own.scope_subject_id = p_subject_id
  UNION ALL
  SELECT 'instructions', own.id, own.workspace_id, NULL::uuid
  FROM opengeni_private.retention_own_instructions_v1(p_account_id, p_subject_id) own
  UNION ALL
  SELECT 'learningSettings', own.id, NULL::uuid, NULL::uuid FROM agent_learning_revisions own
  WHERE own.account_id = p_account_id AND own.subject_id = p_subject_id
$new$),
      (3, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$  deleted_vaults integer := 0;
$old$, $new$  deleted_vaults integer := 0;
  deleted_knowledge integer := 0;
  deleted_skills integer := 0;
  deleted_instructions integer := 0;
  deleted_learning integer := 0;
  owned_knowledge uuid[];
  owned_skills uuid[];
$new$),
      (4, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$    coalesce(array_agg(DISTINCT owned.workspace_id ORDER BY owned.workspace_id)
      FILTER (WHERE owned.workspace_id IS NOT NULL), '{}')
  INTO $old$, $new$    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'knowledge'), '{}'),
    coalesce(array_agg(owned.resource_id) FILTER (WHERE owned.resource_kind = 'skills'), '{}'),
    coalesce(array_agg(DISTINCT owned.workspace_id ORDER BY owned.workspace_id)
      FILTER (WHERE owned.workspace_id IS NOT NULL), '{}')
  INTO $new$),
      (5, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$    owned_subscriptions, owned_workspaces
$old$, $new$    owned_subscriptions, owned_knowledge, owned_skills, owned_workspaces
$new$),
      (6, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$  GET DIAGNOSTICS deleted_vaults = ROW_COUNT;
$old$, $new$  GET DIAGNOSTICS deleted_vaults = ROW_COUNT;

  -- 2171: what only the member could read, and later the workspace. Entries,
  -- like other rows of a workspace, point at each other, so those keys are
  -- checked at the commit, as for an ordinary workspace deletion.
  PERFORM opengeni_private.defer_workspace_cascade_foreign_keys();
  DELETE FROM knowledge_entries own
  WHERE own.account_id = p_account_id AND own.id = ANY(owned_knowledge);
  GET DIAGNOSTICS deleted_knowledge = ROW_COUNT;
  DELETE FROM knowledge_review_batches batch
  WHERE batch.account_id = p_account_id AND batch.owner_key = 'personal:' || member.subject_id;
  deleted_skills := opengeni_private.retention_delete_own_skills_v1(
    p_account_id, owned_skills, personal_workspace);
  PERFORM pg_catalog.set_config('opengeni.retention_delete_subject', member.subject_id, true);
  DELETE FROM agent_learning_revisions own
  WHERE own.account_id = p_account_id AND own.subject_id = member.subject_id;
  GET DIAGNOSTICS deleted_learning = ROW_COUNT;
  PERFORM pg_catalog.set_config('opengeni.retention_delete_subject', '', true);
$new$),
      (7, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$    deleted_documents := deleted_documents + changed_rows;
$old$, $new$    deleted_documents := deleted_documents + changed_rows;
    DELETE FROM personal_instruction_heads own
    WHERE own.workspace_id = current_workspace AND own.subject_id = member.subject_id;
    DELETE FROM personal_instruction_revisions own
    WHERE own.workspace_id = current_workspace AND own.subject_id = member.subject_id;
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    deleted_instructions := deleted_instructions + changed_rows;
$new$),
      (8, 'finalize_organization_retention_deletion(uuid,uuid,uuid,text)', $old$    'connectedMachinesTombstoned', tombstoned_machines,
$old$, $new$    'connectedMachinesTombstoned', tombstoned_machines,
    'knowledge', deleted_knowledge, 'skills', deleted_skills,
    'instructions', deleted_instructions, 'learningSettings', deleted_learning,
$new$),
      (9, 'preference_registry_guard_head_mutation()', $old$DECLARE lifecycle_operation text;
BEGIN
$old$, $new$DECLARE lifecycle_operation text;
BEGIN
  -- 2171: the Skill that replaced this one is being deleted after the retention period.
  IF TG_OP='UPDATE'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND OLD.account_id::text=current_setting('opengeni.account_id',true)
    AND OLD.superseded_by_preference_id::text=current_setting('opengeni.skill_remove_head',true)
    AND NEW.superseded_by_preference_id IS NULL
    AND to_jsonb(NEW)-'superseded_by_preference_id'=to_jsonb(OLD)-'superseded_by_preference_id'
  THEN RETURN NEW; END IF;
$new$),
      (10, 'opengeni_private.guard_workspace_owned_skill_history_delete()', $old$  IF TG_OP='DELETE'
    AND current_user=$old$, $new$  -- 2171: the Skill this event names is being deleted after the retention period.
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='preference_registry_events'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND to_jsonb(OLD)->>'account_id'=current_setting('opengeni.account_id',true)
    AND to_jsonb(OLD)->>'related_preference_id'=current_setting('opengeni.skill_remove_head',true)
    AND to_jsonb(NEW)->>'related_preference_id' IS NULL
    AND to_jsonb(NEW)-'related_preference_id'=to_jsonb(OLD)-'related_preference_id'
  THEN RETURN NEW; END IF;
  IF TG_OP='DELETE'
    AND current_user=$new$),
      (11, 'skill_guard_legacy_activation()', $old$BEGIN
  IF NEW.active_revision_id IS NOT NULL THEN
$old$, $new$BEGIN
  -- 2171: losing the link to the Skill that replaced it activates nothing.
  IF TG_OP='UPDATE'
    AND to_jsonb(NEW)-'superseded_by_preference_id'=to_jsonb(OLD)-'superseded_by_preference_id'
  THEN RETURN NEW; END IF;
  IF NEW.active_revision_id IS NOT NULL THEN
$new$),
      (12, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$  WHERE owned.resource_kind = 'documents';
$old$, $new$  WHERE owned.resource_kind = 'documents';
  -- 2171: and the member's Only me files. One that is read through a chat
  -- belongs to that chat.
  owned_files := owned_files || ARRAY(SELECT file.id FROM files file
    WHERE file.account_id = p_account_id
      AND file.private_owner_subject_ids = ARRAY[member_subject]
      AND file.read_through_session_id IS NULL);
$new$),
      (13, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$      AND file.owner_subject_id = member_subject
$old$, $new$      AND (file.owner_subject_id = member_subject
        OR file.private_owner_subject_ids = ARRAY[member_subject])
$new$),
      -- One condition per column, so that many files don't meet every entry.
      (14, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$        WHERE file.id IN (reference.prepared_file_id, reference.access_file_id)
          AND reference.account_id = p_account_id
          AND NOT (reference.scope = 'personal' AND reference.scope_subject_id = member_subject));
$old$, $new$        WHERE reference.prepared_file_id = file.id AND reference.account_id = p_account_id
          AND NOT (reference.scope = 'personal' AND reference.scope_subject_id = member_subject))
      AND NOT EXISTS (SELECT 1 FROM knowledge_entries reference
        WHERE reference.access_file_id = file.id AND reference.account_id = p_account_id
          AND NOT (reference.scope = 'personal' AND reference.scope_subject_id = member_subject));
$new$),
      -- And what is in use is looked up once for a workspace, not for each file.
      (15, 'opengeni_private.organization_retention_file_candidates(uuid,uuid)', $old$      AND file.id <> ALL(opengeni_private.retention_files_named_v1(
        p_account_id, shared_workspace, member_subject, unreferenced))
$old$, $new$      AND file.id NOT IN (SELECT unnest(opengeni_private.retention_files_named_v1(
        p_account_id, shared_workspace, member_subject, unreferenced)))
$new$)
    ) AS edits(ordinal, routine_name, old_text, new_text) ORDER BY ordinal
  LOOP
    routine := pg_catalog.to_regprocedure(CASE
      WHEN edit.routine_name LIKE 'opengeni_private.%' THEN edit.routine_name
      ELSE pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || edit.routine_name
    END);
    IF routine IS NULL THEN
      RAISE EXCEPTION '2171: % is missing', edit.routine_name USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.strpos(definition, edit.new_text) > 0;
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, edit.old_text, ''))
      <> pg_catalog.length(edit.old_text)
    THEN
      RAISE EXCEPTION '2171: % is not the routine this migration expects (edit %)',
        routine, edit.ordinal USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, edit.old_text, edit.new_text);
  END LOOP;
END
$edits$;
