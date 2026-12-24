-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: the same two foreign keys were valid until this statement, and both tables hold only Skills and their history
-- A Skill can be deleted when a Skill elsewhere still says that it was replaced
-- by it. Skills replace each other only in the same place, but the new one may
-- move afterwards: a person's own Skill becomes a shared one, for instance.
-- Removing it for good, or deleting its workspace, then failed at the commit
-- with a foreign-key error, and failed again on every new try.
--
-- Now the two foreign keys empty the link, whatever deletes the Skill. The
-- replaced Skill stays replaced, and its history keeps who did it, when and
-- why (2171 already allows that). A foreign key's own update meets the guards
-- on both tables, so they let through exactly that one, and none of them reads
-- another row for it.
--
-- 2171 emptied the links by itself, for the deletion after the retention
-- period only. That part goes, with its exceptions in the guards.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $routine$
BEGIN
  EXECUTE pg_catalog.format($create$
-- A Skill of the member's own, with its history, and the Skills of their
-- Personal workspace, which aren't counted. Where one was installed from a
-- source, the installation goes with it, unless something else owns that too.
-- Whatever it replaced loses the link by its foreign key (2223).
CREATE OR REPLACE FUNCTION opengeni_private.retention_delete_own_skills_v1(
  p_account_id uuid, p_skill_ids uuid[], p_personal_workspace uuid)
RETURNS integer LANGUAGE plpgsql
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  previous_workspace text := current_setting('opengeni.workspace_id', true);
  current_workspace uuid;
  personal_skills uuid[];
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
$create$, pg_catalog.current_schema());
END
$routine$;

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
      (1, 'preference_registry_guard_head_mutation()', $old$  -- 2171: the Skill that replaced this one is being deleted after the retention period.
  IF TG_OP='UPDATE'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND OLD.account_id::text=current_setting('opengeni.account_id',true)
    AND OLD.superseded_by_preference_id::text=current_setting('opengeni.skill_remove_head',true)
    AND NEW.superseded_by_preference_id IS NULL
    AND to_jsonb(NEW)-'superseded_by_preference_id'=to_jsonb(OLD)-'superseded_by_preference_id'
  THEN RETURN NEW; END IF;
$old$, $new$  -- 2223: the Skill that replaced this one is gone, and its foreign key empties the link.
  IF TG_OP='UPDATE' AND pg_trigger_depth()>1
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND OLD.superseded_by_preference_id IS NOT NULL AND NEW.superseded_by_preference_id IS NULL
    AND to_jsonb(NEW)-'superseded_by_preference_id'=to_jsonb(OLD)-'superseded_by_preference_id'
  THEN RETURN NEW; END IF;
$new$),
      (2, 'opengeni_private.guard_workspace_owned_skill_history_delete()', $old$  -- 2171: the Skill this event names is being deleted after the retention period.
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='preference_registry_events'
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND to_jsonb(OLD)->>'account_id'=current_setting('opengeni.account_id',true)
    AND to_jsonb(OLD)->>'related_preference_id'=current_setting('opengeni.skill_remove_head',true)
    AND to_jsonb(NEW)->>'related_preference_id' IS NULL
    AND to_jsonb(NEW)-'related_preference_id'=to_jsonb(OLD)-'related_preference_id'
  THEN RETURN NEW; END IF;
$old$, $new$  -- 2223: the Skill this event names is gone, and its foreign key empties the link.
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='preference_registry_events' AND pg_trigger_depth()>1
    AND current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID))
    AND to_jsonb(OLD)->>'related_preference_id' IS NOT NULL
    AND to_jsonb(NEW)->>'related_preference_id' IS NULL
    AND to_jsonb(NEW)-'related_preference_id'=to_jsonb(OLD)-'related_preference_id'
  THEN RETURN NEW; END IF;
$new$),
      -- Row security would hide the text of a Skill in another place from it.
      (3, 'preference_registry_validate_head()', $old$BEGIN
  IF NEW.active_revision_id IS NOT NULL AND NOT EXISTS ($old$, $new$BEGIN
  -- 2223: losing the link to the Skill that replaced it changes no text.
  IF TG_OP='UPDATE'
    AND to_jsonb(NEW)-'superseded_by_preference_id'=to_jsonb(OLD)-'superseded_by_preference_id'
  THEN RETURN NEW; END IF;
  IF NEW.active_revision_id IS NOT NULL AND NOT EXISTS ($new$)
    ) AS edits(ordinal, routine_name, old_text, new_text) ORDER BY ordinal
  LOOP
    routine := pg_catalog.to_regprocedure(CASE
      WHEN edit.routine_name LIKE 'opengeni_private.%' THEN edit.routine_name
      ELSE pg_catalog.quote_ident(pg_catalog.current_schema()) || '.' || edit.routine_name
    END);
    IF routine IS NULL THEN
      RAISE EXCEPTION '2223: % is missing', edit.routine_name USING ERRCODE = '55000';
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    -- Already changed: running this file again changes nothing.
    CONTINUE WHEN pg_catalog.strpos(definition, edit.new_text) > 0;
    IF pg_catalog.length(definition)
      - pg_catalog.length(pg_catalog.replace(definition, edit.old_text, ''))
      <> pg_catalog.length(edit.old_text)
    THEN
      RAISE EXCEPTION '2223: % is not the routine this migration expects (edit %)',
        routine, edit.ordinal USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(definition, edit.old_text, edit.new_text);
  END LOOP;
END
$edits$;

ALTER TABLE preference_registry_preferences
  DROP CONSTRAINT preference_registry_preferences_superseded_by_fk,
  ADD CONSTRAINT preference_registry_preferences_superseded_by_fk
    FOREIGN KEY (account_id, superseded_by_preference_id)
    REFERENCES preference_registry_preferences(account_id, id)
    ON DELETE SET NULL (superseded_by_preference_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE preference_registry_events
  DROP CONSTRAINT preference_registry_events_related_fk,
  ADD CONSTRAINT preference_registry_events_related_fk
    FOREIGN KEY (account_id, related_preference_id)
    REFERENCES preference_registry_preferences(account_id, id)
    ON DELETE SET NULL (related_preference_id) DEFERRABLE INITIALLY DEFERRED;
