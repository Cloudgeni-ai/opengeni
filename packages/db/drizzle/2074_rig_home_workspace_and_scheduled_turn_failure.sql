-- deployment-mode: rolling
-- Two facts a later step needs, recorded where they are known.
--
-- 1. A turn's materialized rig names the workspace its version lives in.
--    materialize_scoped_rig_version_for_attempt (latest definition 1512)
--    reads an organization or personal rig's version by account, so a chat in
--    one workspace can run on a version whose rows live in another. The turn
--    then asks for a background provider-image rebuild of that version, and
--    the rebuild reads the version under the workspace it is given. Given the
--    chat's workspace, it never found an organization or personal version, so
--    that rig's image was never refreshed and the next turn asked again. The
--    result now also carries homeWorkspaceId, the version row's own
--    workspace_id. Everything else in the function is 1512's, unchanged.
--
-- 2. A failed scheduled turn keeps its failure on the run.
--    settle_scheduled_run_from_terminal_turn (baseline) settles a scheduled
--    run when its turn ends and records only error = 'scheduled_turn_failed',
--    so the schedule's blocker review never knew why the turn failed and
--    could not tell a failure only a person can fix. It now also copies a
--    closed projection of the turn's own turn.failed event (its code, the
--    recoveryHint that says whether a person must act, a capacity wait's
--    reason, and the refusal class and model a subscription refusal names)
--    into the new nullable column scheduled_task_runs.turn_failure. error is
--    unchanged.
--    The function keeps the owner-trigger guard 1968 put at the start of
--    every owner SECURITY DEFINER trigger function.
--    The event is written in the same transaction before the turn's status,
--    as every settlement path does. When it is not there or not readable,
--    turn_failure stays null and the run reads exactly as before. The lookup
--    is one probe of session_events_workspace_turn_type_idx, only for a
--    scheduled turn that failed.
--
-- Rolling and rollback: the earlier release never reads homeWorkspaceId or
-- turn_failure; jsonb results ignore extra keys and its run queries name
-- their columns. Workers of this release fall back to the chat's workspace
-- when homeWorkspaceId is absent (an earlier function during the rollout).
-- Runs settled before this migration keep turn_failure null. ADD COLUMN of a
-- nullable column without a default changes no row and holds ACCESS
-- EXCLUSIVE on scheduled_task_runs for an instant, bounded by lock_timeout.
-- CREATE OR REPLACE keeps each routine's OID, owner, grants and signature;
-- their language, SECURITY DEFINER and search_path are restated exactly as
-- every install has them (`{{schema}}` stands for this install's data
-- schema), so runtime posture is unchanged. Rerunning changes nothing.
SET LOCAL lock_timeout = '5s';

ALTER TABLE scheduled_task_runs ADD COLUMN IF NOT EXISTS turn_failure jsonb;

DO $rig_home_workspace_and_scheduled_turn_failure$
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION materialize_scoped_rig_version_for_attempt(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_turn_id uuid, p_attempt_id uuid, p_execution_generation integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO '{{schema}}', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  session_row sessions%ROWTYPE;
  rig_row rigs%ROWTYPE;
  version_row rig_versions%ROWTYPE;
  initiating_subject text;
  resolved_count integer;
  result jsonb;
BEGIN
  IF p_account_id IS DISTINCT FROM nullif(
      pg_catalog.current_setting('opengeni.account_id', true), '')::uuid
    OR p_workspace_id IS DISTINCT FROM nullif(
      pg_catalog.current_setting('opengeni.workspace_id', true), '')::uuid
  THEN RAISE EXCEPTION 'rig runtime scope mismatch' USING ERRCODE = '42501'; END IF;
  INSERT INTO opengeni_private.scoped_compute_capabilities(
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(), 'runtime')
  ON CONFLICT DO NOTHING;
  SELECT session_value.* INTO STRICT session_row
  FROM sessions session_value
  JOIN session_turns turn_value ON turn_value.id = p_turn_id
    AND turn_value.account_id = session_value.account_id
    AND turn_value.workspace_id = session_value.workspace_id
    AND turn_value.session_id = session_value.id
  JOIN session_turn_attempts attempt ON attempt.id = p_attempt_id
    AND attempt.account_id = session_value.account_id
    AND attempt.workspace_id = session_value.workspace_id
    AND attempt.session_id = session_value.id AND attempt.turn_id = turn_value.id
  WHERE session_value.id = p_session_id AND session_value.account_id = p_account_id
    AND session_value.workspace_id = p_workspace_id
    AND session_value.active_turn_id = p_turn_id
    AND turn_value.active_attempt_id = p_attempt_id
    AND turn_value.execution_generation = p_execution_generation
    AND turn_value.status = 'running'
    AND attempt.execution_generation = p_execution_generation
    AND attempt.state IN ('claimed','running') AND attempt.closed_at IS NULL
    AND attempt.quiesced_at IS NULL
  FOR SHARE OF session_value, turn_value, attempt;
  initiating_subject := coalesce(
    nullif(pg_catalog.current_setting('opengeni.initiating_human_subject_id', true), ''),
    nullif(pg_catalog.current_setting('opengeni.subject_id', true), '')
  );
  SELECT rig.* INTO STRICT rig_row FROM rigs rig
  WHERE rig.id = session_row.rig_id AND rig.account_id = p_account_id
    AND rig.status = 'active';
  SELECT version.* INTO STRICT version_row FROM rig_versions version
  WHERE version.id = session_row.rig_version_id AND version.rig_id = rig_row.id
    AND version.account_id = p_account_id;
  IF rig_row.authority_scope = 'workspace'
    AND rig_row.workspace_id IS DISTINCT FROM p_workspace_id
  THEN RAISE EXCEPTION 'workspace rig is outside the runtime workspace'
    USING ERRCODE = '42501';
  ELSIF rig_row.authority_scope = 'organization'
    AND NOT opengeni_private.organization_compute_reaches_v2(
      p_workspace_id, get_workspace_kind(p_account_id, p_workspace_id) = 'personal',
      EXISTS (
        SELECT 1 FROM organization_managed_workspaces managed
        WHERE managed.account_id = p_account_id AND managed.workspace_id = p_workspace_id
      ),
      EXISTS (
        SELECT 1 FROM organization_managed_workspaces managed
        WHERE managed.account_id = p_account_id AND managed.workspace_id = p_workspace_id
          AND managed.source = 'console_test'
      ),
      rig_row.workspace_id, rig_row.allowed_workspace_ids, rig_row.allow_personal_workspaces,
      rig_row.allow_managed_workspaces)
  THEN RAISE EXCEPTION 'organization rig does not work in the runtime workspace'
    USING ERRCODE = '42501';
  ELSIF rig_row.authority_scope = 'user' THEN
    SELECT count(*)::integer INTO resolved_count
    FROM resolve_session_attempt_personal_resources(
      p_account_id, p_workspace_id, p_attempt_id
    ) resolved
    WHERE resolved.resource_kind = 'rig' AND resolved.resource_id = rig_row.id
      AND resolved.resource_version_id = version_row.id
      AND resolved.authority_id = rig_row.authority_id
      AND resolved.authority_generation = rig_row.generation;
    IF resolved_count <> 1 THEN
      RAISE EXCEPTION 'personal rig grant is not exact or current'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  result := pg_catalog.jsonb_build_object(
    'rigName', rig_row.name,
    'homeWorkspaceId', version_row.workspace_id,
    'version', pg_catalog.jsonb_build_object(
      'id', version_row.id, 'rigId', version_row.rig_id,
      'version', version_row.version, 'image', version_row.image,
      'setupScript', version_row.setup_script, 'checks', version_row.checks,
      'credentialHooks', version_row.credential_hooks,
      'defaultVariableSetIds', version_row.default_variable_set_ids,
      'changelog', version_row.changelog, 'providerImages', version_row.provider_images,
      'createdBy', version_row.created_by, 'active', version_row.active,
      'createdAt', version_row.created_at
    )
  );
  INSERT INTO audit_events(
    account_id, workspace_id, subject_id, action, target_type, target_id,
    metadata, metadata_codec_version
  ) VALUES (
    p_account_id, p_workspace_id, initiating_subject, 'rig.materialized', 'rig',
    rig_row.id::text, pg_catalog.jsonb_build_object(
      'scope', rig_row.authority_scope, 'generation', rig_row.generation,
      'versionId', version_row.id, 'sessionId', p_session_id,
      'turnId', p_turn_id, 'attemptId', p_attempt_id,
      'executionGeneration', p_execution_generation
    ), 1
  );
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned()
    AND capability_kind = 'runtime';
  RETURN result;
EXCEPTION WHEN OTHERS THEN
  DELETE FROM opengeni_private.scoped_compute_capabilities
  WHERE backend_pid = pg_catalog.pg_backend_pid()
    AND transaction_id = pg_catalog.pg_current_xact_id_if_assigned();
  RAISE;
END
$$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));

  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION settle_scheduled_run_from_terminal_turn() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', '{{schema}}', 'public', 'pg_temp'
    AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE affected integer; failure jsonb;
BEGIN
  IF NEW.scheduled_task_run_id IS NULL
    OR NEW.status NOT IN ('completed','failed','cancelled','superseded','withdrawn_for_edit')
    OR NEW.status IS NOT DISTINCT FROM OLD.status
  THEN RETURN NEW; END IF;
  -- The turn's own failure, as its turn.failed event recorded it. Only
  -- closed facts, each bounded: the code, the recovery it needs, a capacity
  -- wait's reason, and a subscription refusal's class and model.
  IF NEW.status = 'failed' THEN
    SELECT jsonb_strip_nulls(jsonb_build_object(
        'code', left(event.payload ->> 'code', 128),
        'recoveryHint', CASE WHEN jsonb_typeof(event.payload -> 'recoveryHint') = 'string'
            AND (event.payload ->> 'recoveryHint') IN ('user', 'reset', 'automatic', 'wait')
          THEN event.payload ->> 'recoveryHint' END,
        'waitReason', CASE WHEN jsonb_typeof(event.payload -> 'waitReason') = 'string'
          THEN left(event.payload ->> 'waitReason', 64) END,
        'refusal', CASE WHEN jsonb_typeof(event.payload -> 'refusal') = 'string'
          THEN left(event.payload ->> 'refusal', 64) END,
        'model', CASE WHEN jsonb_typeof(event.payload -> 'model') = 'string'
          THEN left(event.payload ->> 'model', 256) END))
      INTO failure
    FROM session_events event
    WHERE event.workspace_id = NEW.workspace_id AND event.turn_id = NEW.id
      AND event.type = 'turn.failed'
      AND event.account_id = NEW.account_id AND event.session_id = NEW.session_id
      AND jsonb_typeof(event.payload -> 'code') = 'string'
    ORDER BY event.sequence DESC
    LIMIT 1;
  END IF;
  INSERT INTO opengeni_private.scheduled_personal_resource_capabilities (
    backend_pid, transaction_id, capability_kind
  ) VALUES (pg_backend_pid(), pg_current_xact_id(), 'run_lifecycle')
  ON CONFLICT DO NOTHING;
  UPDATE scheduled_task_runs run
  SET status = CASE WHEN NEW.status = 'completed' THEN 'succeeded'
    WHEN NEW.status = 'failed' THEN 'failed' ELSE 'skipped' END,
    error = CASE WHEN NEW.status = 'completed' THEN NULL
      ELSE 'scheduled_turn_' || NEW.status END,
    turn_failure = failure,
    completed_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE run.id = NEW.scheduled_task_run_id
    AND run.account_id = NEW.account_id
    AND run.workspace_id = NEW.workspace_id
    AND run.session_id = NEW.session_id
    AND run.status = 'dispatched';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN
    PERFORM 1 FROM scheduled_task_runs run
    WHERE run.id = NEW.scheduled_task_run_id
      AND run.account_id = NEW.account_id
      AND run.workspace_id = NEW.workspace_id
      AND run.session_id = NEW.session_id
      AND run.status IN ('succeeded','failed','skipped');
    IF NOT FOUND THEN RAISE EXCEPTION 'scheduled run terminal turn settlement changed'
      USING ERRCODE = '42501'; END IF;
  END IF;
  DELETE FROM opengeni_private.scheduled_personal_resource_capabilities
  WHERE backend_pid = pg_backend_pid()
    AND transaction_id = pg_current_xact_id_if_assigned()
    AND capability_kind = 'run_lifecycle';
  RETURN NEW;
END;
END
$$;
$definition$, '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$rig_home_workspace_and_scheduled_turn_failure$;
