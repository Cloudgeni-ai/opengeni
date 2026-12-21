-- deployment-mode: rolling
-- contract-step: "perf(db): allocate session event sequences from the event cursor" (#9068) and "fix(db): read Console activity from the session event cursor before retiring the projection" (#9179); from a release containing both, no binary reads or writes sessions.last_sequence and every activity reader, Console session counts included, takes activity from the event cursor (lists since 1878)
-- online-safety-exception: explicit-lock: the column drop, the trigger changes and the view swap take ACCESS EXCLUSIVE on both tables anyway; locking sessions first matches event writers (session, then cursor), so a writer waits instead of deadlocking
-- Contract step of 1878: an event append stops rewriting the sessions row.
--
-- Until now every semantic event insert also updated sessions.last_sequence
-- (and usually updated_at) from the AFTER STATEMENT cursor trigger. sessions
-- is a wide row (large jsonb columns, most of them TOASTed) with dozens of
-- indexes and row triggers, so each of those updates was a non-HOT tuple
-- version: a new heap tuple, an entry in every index, every row trigger, and
-- the WAL for all of it, per event group. The event cursor already holds the
-- authoritative last sequence and (since 1878) the session's activity, and it
-- is locked by the same writer, so the projection carried no information.
--
-- This step:
-- * the cursor trigger no longer updates sessions;
-- * every SQL routine that allocated an event sequence from
--   sessions.last_sequence (visibility transition, fork, fork runtime setup,
--   refused-create discard, membership removal) reads and locks the event
--   cursor instead, after the session row (the canonical order);
-- * the guards that kept the projection consistent with the cursor
--   (prevent_session_event_projection_regression and the deferred
--   assert_session_event_projection_not_ahead constraint trigger) go with it;
-- * session-list hints for activity now come from the cursor: a cursor
--   activity change notifies, and sessions_list_update no longer watches
--   updated_at. Every sessions.updated_at change is still copied to the cursor
--   by sessions_mirror_activity_to_event_cursor (1878), so a session write
--   that only bumps its activity still sends exactly one hint;
-- * insights_audience_sessions is recreated without the column;
-- * connected_machine_audience_inventory files each person's machine notice
--   under the chat they used last. It ordered chats by sessions.updated_at,
--   which an event no longer advances, so it now orders them by the cursor's
--   activity_at like every other activity reader. Only that ORDER BY changes;
-- * sessions.last_sequence is dropped.
--
-- No data moves: the cursor has carried every session's last sequence since
-- it was introduced, and the BEFORE INSERT legacy normalizer keeps rebasing a
-- stale single-row writer onto the cursor.
--
-- Rolling: the previous release must contain both #9068 and #9179. It then
-- allocates from the cursor and never names sessions.last_sequence; list
-- readers take activity from the cursor since 1878, Console session counts
-- since #9179, and the list hint payload is unchanged.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

LOCK TABLE sessions, session_event_cursors IN ACCESS EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION transition_session_visibility(p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_actor_subject_id text, p_target_visibility text, p_expected_authority_epoch integer, p_operation_key text, p_canonical_request_hash text, p_activation_version integer)
 RETURNS TABLE(operation_id uuid, event_id uuid, event_sequence integer, visibility text, authority_epoch integer, owner_organization_membership_id uuid, changed boolean, replay boolean, interrupted_attempt_count integer, cancelled_turn_count integer, cancelled_update_count integer, paused_goal_count integer, revoked_grant_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  actor_membership organization_memberships%ROWTYPE;
  session_row sessions%ROWTYPE;
  receipt_row session_command_receipts%ROWTYPE;
  new_epoch integer;
  grant_count integer := 0;
  event_row_id uuid;
  event_row_sequence integer;
  -- 2091: the session's event sequence, from its event cursor.
  session_sequence integer;
  visibility_write_capability_id uuid := gen_random_uuid();
  previous_visibility_capability text := current_setting(
    'opengeni.session_visibility_write_capability', true
  );
  previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
  cancelled_update_ids uuid[] := ARRAY[]::uuid[];
  cancelled_update_id uuid;
  private_blocker text;
BEGIN
  IF p_account_id IS NULL OR p_workspace_id IS NULL OR p_session_id IS NULL
    OR p_actor_subject_id IS NULL OR p_target_visibility IS NULL
    OR p_expected_authority_epoch IS NULL OR p_operation_key IS NULL
    OR p_canonical_request_hash IS NULL OR p_activation_version IS NULL
  THEN RAISE EXCEPTION 'session visibility transition requires complete authority'
    USING ERRCODE = '42501'; END IF;
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
  THEN RAISE EXCEPTION 'session visibility transition authority is invalid'
    USING ERRCODE = '42501'; END IF;
  IF p_target_visibility NOT IN ('user_private', 'workspace_shared')
    OR p_expected_authority_epoch < 1
    OR p_actor_subject_id <> btrim(p_actor_subject_id)
    OR length(p_actor_subject_id) NOT BETWEEN 1 AND 1024
    OR p_operation_key <> btrim(p_operation_key)
    OR length(p_operation_key) NOT BETWEEN 1 AND 1024
    OR p_canonical_request_hash !~ '^[0-9a-f]{64}$'
    OR p_activation_version <> 1
  THEN RAISE EXCEPTION 'session visibility transition request is invalid'
    USING ERRCODE = '22023'; END IF;
  IF NOT session_tenancy_product_activated(p_account_id, p_activation_version) THEN
    RAISE EXCEPTION 'session tenancy product surface is not activated for this organization'
      USING ERRCODE = '55000';
  END IF;

  -- Match the canonical organization-membership lifecycle prefix before any
  -- table/row lock. This keeps visibility changes from reintroducing the
  -- workspace/account lock cycle repaired by migration 0299.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || p_account_id::text, 0
  ));

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'session-tenancy:' || p_workspace_id::text, 0
  ));


  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    'session_visibility_activation', true);
  PERFORM 1 FROM workspaces workspace_row
  WHERE workspace_row.id = p_workspace_id AND workspace_row.account_id = p_account_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session visibility transition workspace is unavailable'
    USING ERRCODE = '42501'; END IF;

  SELECT membership.* INTO actor_membership
  FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = p_actor_subject_id
    AND membership.status = 'active'
  FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT (
    actor_membership.personal_workspace_id = p_workspace_id
    OR EXISTS (
      SELECT 1 FROM workspace_memberships workspace_membership
      WHERE workspace_membership.account_id = p_account_id
        AND workspace_membership.workspace_id = p_workspace_id
        AND workspace_membership.subject_id = p_actor_subject_id
    )
  ) THEN RAISE EXCEPTION 'session visibility transition requires active membership'
    USING ERRCODE = '42501'; END IF;

  SELECT session.* INTO session_row FROM sessions session
  WHERE session.account_id = p_account_id AND session.workspace_id = p_workspace_id
    AND session.id = p_session_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session visibility transition session is unavailable'
    USING ERRCODE = 'P0002'; END IF;
  IF session_row.owner_organization_membership_id IS DISTINCT FROM actor_membership.id
    OR session_row.owner_subject_id IS DISTINCT FROM actor_membership.subject_id
  THEN RAISE EXCEPTION 'session visibility transition is owner-only'
    USING ERRCODE = '42501'; END IF;
  -- The event cursor allocates every event sequence; take it after the
  -- session row, in the order every event insert locks them.
  SELECT cursor.last_sequence INTO session_sequence FROM session_event_cursors cursor
  WHERE cursor.account_id = p_account_id AND cursor.workspace_id = p_workspace_id
    AND cursor.session_id = p_session_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session event cursor is missing'
    USING ERRCODE = '55000'; END IF;

  INSERT INTO session_command_receipts (
    account_id, workspace_id, actor_type, actor_subject_id, action,
    target_session_id, operation_key, canonical_request_hash
  ) VALUES (
    p_account_id, p_workspace_id, 'human', p_actor_subject_id,
    'session.visibility.change', p_session_id, p_operation_key, p_canonical_request_hash
  ) ON CONFLICT DO NOTHING;
  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
  WHERE receipt.workspace_id = p_workspace_id AND receipt.actor_type = 'human'
    AND receipt.actor_subject_id = p_actor_subject_id
    AND receipt.actor_attempt_id IS NULL
    AND receipt.action = 'session.visibility.change'
    AND receipt.target_session_id = p_session_id AND receipt.target_turn_id IS NULL
    AND receipt.operation_key = p_operation_key
  FOR UPDATE;
  IF receipt_row.canonical_request_hash <> p_canonical_request_hash THEN
    RAISE EXCEPTION 'session visibility transition idempotency conflict'
      USING ERRCODE = '23505';
  END IF;
  IF receipt_row.result ->> 'status' = 'applied' THEN
    operation_id := receipt_row.id;
    event_id := nullif(receipt_row.result ->> 'eventId', '')::uuid;
    event_sequence := nullif(receipt_row.result ->> 'eventSequence', '')::integer;
    visibility := receipt_row.result ->> 'visibility';
    authority_epoch := (receipt_row.result ->> 'authorityEpoch')::integer;
    owner_organization_membership_id := actor_membership.id;
    changed := (receipt_row.result ->> 'changed')::boolean;
    replay := true;
    interrupted_attempt_count := 0; cancelled_turn_count := 0;
    cancelled_update_count := 0; paused_goal_count := 0;
    revoked_grant_count := (receipt_row.result ->> 'revokedGrantCount')::integer;
    RETURN NEXT; RETURN;
  END IF;
  IF session_row.authority_epoch <> p_expected_authority_epoch THEN
    RAISE EXCEPTION 'session visibility transition authority epoch conflict'
      USING ERRCODE = '40001';
  END IF;

  new_epoch := session_row.authority_epoch;
  IF session_row.visibility <> p_target_visibility THEN
    IF p_target_visibility = 'user_private' THEN
      -- A private chat accepts no one else's authority. Pending machine input
      -- that carries another person's frozen authority is cancelled as part
      -- of this change instead of refusing it.
      WITH cancelled AS (
        UPDATE session_system_updates pending_update SET state = 'cancelled'
        WHERE pending_update.workspace_id = p_workspace_id
          AND pending_update.session_id = p_session_id
          AND pending_update.state = 'pending'
          AND session_system_update_carries_foreign_authority(pending_update,
            session_row.owner_subject_id, session_row.owner_organization_membership_id)
        RETURNING pending_update.id, pending_update.created_at
      )
      SELECT COALESCE(array_agg(cancelled.id ORDER BY cancelled.created_at, cancelled.id),
        ARRAY[]::uuid[])
      INTO cancelled_update_ids FROM cancelled;
      FOREACH cancelled_update_id IN ARRAY cancelled_update_ids LOOP
        session_sequence := session_sequence + 1;
        INSERT INTO session_events (
          account_id, workspace_id, session_id, sequence, type, payload, occurred_at
        ) VALUES (
          p_account_id, p_workspace_id, p_session_id, session_sequence,
          'system.update.cancelled',
          jsonb_build_object('updateId', cancelled_update_id, 'reason', 'authority_changed'),
          clock_timestamp()
        );
      END LOOP;
      -- A subscription account choice the owner cannot use is removed; the
      -- next response is placed automatically.
      DELETE FROM subscription_session_bindings binding
      WHERE binding.account_id = p_account_id AND binding.workspace_id = p_workspace_id
        AND binding.session_id = p_session_id AND binding.connection_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM subscription_connections connection
          WHERE connection.account_id = binding.account_id
            AND connection.id = binding.connection_id
            AND (connection.ownership <> 'personal'
              OR connection.owner_subject_id = session_row.owner_subject_id));
      -- The application settled the chat's own work under this transaction's
      -- tenancy fence; only what a private chat cannot keep is checked here.
      private_blocker := session_private_transition_blocker(
        p_account_id, p_workspace_id, p_session_id);
      IF private_blocker IS NOT NULL THEN
        RAISE EXCEPTION 'session tenancy mutation requires a quiescent session'
          USING ERRCODE = '55P03', DETAIL = private_blocker;
      END IF;
    END IF;
    new_epoch := session_row.authority_epoch + 1;
    IF new_epoch < 2 THEN RAISE EXCEPTION 'session authority epoch exhausted'
      USING ERRCODE = '22003'; END IF;

    IF p_target_visibility = 'user_private' THEN
      UPDATE organization_user_resource_grants grant_row
      SET status = 'revoked', revoked_at = clock_timestamp(),
        generation = grant_row.generation + 1, updated_at = clock_timestamp()
      WHERE grant_row.account_id = p_account_id
        AND grant_row.workspace_id = p_workspace_id
        AND grant_row.session_id = p_session_id
        AND grant_row.authority_epoch BETWEEN session_row.execution_authority_epoch AND session_row.authority_epoch
        AND grant_row.status = 'active';
      GET DIAGNOSTICS grant_count = ROW_COUNT;
    END IF;

    INSERT INTO session_visibility_write_capabilities (
      backend_pid, transaction_id, capability_id
    ) VALUES (pg_backend_pid(), pg_current_xact_id(), visibility_write_capability_id);
    PERFORM set_config('opengeni.session_visibility_write_capability',
      visibility_write_capability_id::text, true);
    UPDATE sessions transition_target SET
      visibility = p_target_visibility,
      authority_epoch = new_epoch,
      initial_personal_connection_delegations = CASE WHEN p_target_visibility = 'user_private'
        THEN '[]'::jsonb ELSE transition_target.initial_personal_connection_delegations END,
      updated_at = clock_timestamp()
    WHERE transition_target.id = p_session_id
      AND transition_target.authority_epoch = session_row.authority_epoch;
    IF NOT FOUND THEN RAISE EXCEPTION 'session visibility transition lost authority epoch CAS'
      USING ERRCODE = '40001'; END IF;

    INSERT INTO session_events (
      account_id, workspace_id, session_id, sequence, type, payload, occurred_at
    ) VALUES (
      p_account_id, p_workspace_id, p_session_id, session_sequence + 1,
      'session.visibility.changed',
      jsonb_build_object(
        'operationId', receipt_row.id,
        'fromVisibility', CASE session_row.visibility WHEN 'user_private' THEN 'private' ELSE 'workspace' END,
        'toVisibility', CASE p_target_visibility WHEN 'user_private' THEN 'private' ELSE 'workspace' END,
        'previousAuthorityEpoch', session_row.authority_epoch,
        'authorityEpoch', new_epoch,
        'interruptedAttemptCount', 0, 'cancelledTurnCount', 0,
        'cancelledUpdateCount', cardinality(cancelled_update_ids), 'pausedGoalCount', 0,
        'revokedGrantCount', grant_count
      ), clock_timestamp()
    ) RETURNING id, sequence INTO event_row_id, event_row_sequence;
    DELETE FROM session_visibility_write_capabilities capability
    WHERE capability.backend_pid = pg_backend_pid()
      AND capability.transaction_id = pg_current_xact_id()
      AND capability.capability_id = visibility_write_capability_id;
    PERFORM set_config('opengeni.session_visibility_write_capability',
      CASE WHEN previous_visibility_capability IS NULL THEN '' ELSE previous_visibility_capability END,
      true);
  END IF;

  UPDATE session_command_receipts SET result = jsonb_build_object(
    'status', 'applied', 'eventId', event_row_id,
    'eventSequence', event_row_sequence, 'visibility', p_target_visibility,
    'authorityEpoch', new_epoch, 'changed', session_row.visibility <> p_target_visibility,
    'revokedGrantCount', grant_count
  ), updated_at = clock_timestamp() WHERE id = receipt_row.id;

  operation_id := receipt_row.id; event_id := event_row_id;
  event_sequence := event_row_sequence; visibility := p_target_visibility;
  authority_epoch := new_epoch;
  owner_organization_membership_id := actor_membership.id;
  changed := session_row.visibility <> p_target_visibility; replay := false;
  interrupted_attempt_count := 0; cancelled_turn_count := 0;
  cancelled_update_count := cardinality(cancelled_update_ids); paused_goal_count := 0;
  revoked_grant_count := grant_count;
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    CASE WHEN previous_lifecycle IS NULL THEN '' ELSE previous_lifecycle END, true);
  RETURN NEXT;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    CASE WHEN previous_lifecycle IS NULL THEN '' ELSE previous_lifecycle END, true);
  PERFORM set_config('opengeni.session_visibility_write_capability',
    CASE WHEN previous_visibility_capability IS NULL THEN '' ELSE previous_visibility_capability END,
    true);
  RAISE;
END
$function$;

CREATE OR REPLACE FUNCTION opengeni_private.configure_fork_session_runtime(p_account_id uuid, p_workspace_id uuid, p_source_session_id uuid, p_destination_session_id uuid, p_actor_subject_id text, p_variable_set_ids jsonb, p_rig_id uuid, p_rig_version_id uuid, p_configuration_digest text)
 RETURNS TABLE(runtime_event_id uuid, runtime_event_sequence integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  destination_session sessions%ROWTYPE;
  runtime_marker jsonb;
  selected_count integer;
  selected_last uuid;
  destination_activity_revision bigint;
  previous_gate_state text := current_setting('opengeni.session_activity_gate_state', true);
  previous_gate_workspace text := current_setting(
    'opengeni.session_activity_gate_workspace_id', true
  );
BEGIN
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
  THEN
    RAISE EXCEPTION 'fork runtime configuration authority is invalid'
      USING ERRCODE = '42501';
  END IF;
  IF p_account_id IS NULL OR p_workspace_id IS NULL
    OR p_source_session_id IS NULL OR p_destination_session_id IS NULL
    OR p_actor_subject_id IS NULL OR p_variable_set_ids IS NULL
    OR p_configuration_digest !~ '^[0-9a-f]{64}$'
    OR nullif(previous_gate_state, '') IS NOT NULL
    OR nullif(previous_gate_workspace, '') IS NOT NULL
  THEN
    RAISE EXCEPTION 'fork runtime configuration request is invalid'
      USING ERRCODE = '22023';
  END IF;

  PERFORM acquire_session_tenancy_fence(p_workspace_id);
  SELECT session_value.* INTO destination_session
  FROM sessions session_value
  WHERE session_value.account_id = p_account_id
    AND session_value.workspace_id = p_workspace_id
    AND session_value.id = p_destination_session_id
  FOR UPDATE;
  IF NOT FOUND
    OR destination_session.forked_from_session_id IS DISTINCT FROM p_source_session_id
    OR destination_session.owner_subject_id IS DISTINCT FROM p_actor_subject_id
  THEN
    RAISE EXCEPTION 'fork runtime destination is unavailable'
      USING ERRCODE = '42501';
  END IF;

  runtime_marker := destination_session.metadata -> 'forkRuntimeConfiguration';
  IF runtime_marker IS NOT NULL THEN
    IF runtime_marker ->> 'digest' IS DISTINCT FROM p_configuration_digest THEN
      RAISE EXCEPTION 'session fork idempotency conflict' USING ERRCODE = '23505';
    END IF;
    runtime_event_id := nullif(runtime_marker ->> 'eventId', '')::uuid;
    runtime_event_sequence := (runtime_marker ->> 'eventSequence')::integer;
    IF runtime_event_id IS NULL OR runtime_event_sequence IS NULL THEN
      RAISE EXCEPTION 'fork runtime configuration marker is incomplete'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;

  IF destination_session.status <> 'idle'
    OR destination_session.active_turn_id IS NOT NULL
    OR destination_session.active_sandbox_id IS NOT NULL
    OR destination_session.sandbox_group_id IS DISTINCT FROM destination_session.id
  THEN
    RAISE EXCEPTION 'fork runtime destination is not fresh and quiescent'
      USING ERRCODE = '23514';
  END IF;
  IF jsonb_typeof(p_variable_set_ids) <> 'array' THEN
    RAISE EXCEPTION 'fork runtime Variable Set ids must be an array'
      USING ERRCODE = '22023';
  END IF;
  selected_count := jsonb_array_length(p_variable_set_ids);
  IF selected_count <> 0
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_variable_set_ids) item(value)
      WHERE jsonb_typeof(item.value) <> 'string'
        OR (item.value #>> '{}') !~*
          '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    )
    OR selected_count <> (
      SELECT count(DISTINCT value)
      FROM jsonb_array_elements_text(p_variable_set_ids) selected(value)
    )
  THEN
    RAISE EXCEPTION 'fork runtime Variable Set selection is invalid'
      USING ERRCODE = '22023';
  END IF;
  SELECT selected.value::uuid INTO selected_last
  FROM jsonb_array_elements_text(p_variable_set_ids)
    WITH ORDINALITY selected(value, position)
  ORDER BY selected.position DESC
  LIMIT 1;

  IF (p_rig_id IS NULL) <> (p_rig_version_id IS NULL)
    OR (
      p_rig_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM rig_versions rig_version
        WHERE rig_version.account_id = p_account_id
          AND rig_version.rig_id = p_rig_id
          AND rig_version.id = p_rig_version_id
          AND rig_version.active
      )
    )
  THEN
    RAISE EXCEPTION 'fork runtime Rig selection is unavailable'
      USING ERRCODE = '42501';
  END IF;

  runtime_event_id := gen_random_uuid();
  -- 2091: the next sequence comes from the event cursor, locked after the
  -- session row as every event insert locks them.
  SELECT cursor.last_sequence + 1 INTO runtime_event_sequence
  FROM session_event_cursors cursor
  WHERE cursor.account_id = p_account_id
    AND cursor.workspace_id = p_workspace_id
    AND cursor.session_id = p_destination_session_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session event cursor is missing' USING ERRCODE = '55000';
  END IF;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard DEFERRED;
  PERFORM set_config('opengeni.session_activity_gate_state', 'open', true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id', p_workspace_id::text, true);
  UPDATE sessions session_value SET
    variable_set_ids = p_variable_set_ids,
    variable_set_id = selected_last,
    rig_id = p_rig_id,
    rig_version_id = p_rig_version_id,
    metadata = session_value.metadata || jsonb_build_object(
      'forkRuntimeConfiguration', jsonb_build_object(
        'digest', p_configuration_digest,
        'eventId', runtime_event_id,
        'eventSequence', runtime_event_sequence,
        'variableSetIds', p_variable_set_ids,
        'rigId', p_rig_id,
        'rigVersionId', p_rig_version_id
      )
    ),
    updated_at = clock_timestamp()
  WHERE session_value.account_id = p_account_id
    AND session_value.workspace_id = p_workspace_id
    AND session_value.id = p_destination_session_id;

  INSERT INTO session_events (
    id, account_id, workspace_id, session_id, sequence, type, payload, occurred_at
  ) VALUES (
    runtime_event_id, p_account_id, p_workspace_id, p_destination_session_id,
    runtime_event_sequence, 'session.runtime.configured', jsonb_build_object(
      'sourceSessionId', p_source_session_id,
      'variableSetIds', p_variable_set_ids,
      'rigId', p_rig_id,
      'rigVersionId', p_rig_version_id,
      'collisionPolicy', 'later_selected_set_wins'
    ), clock_timestamp()
  );
  INSERT INTO audit_events (
    account_id, workspace_id, subject_id, action, target_type, target_id,
    metadata, metadata_codec_version
  ) VALUES (
    p_account_id, p_workspace_id, p_actor_subject_id,
    'session.runtime.configured', 'session', p_destination_session_id::text,
    jsonb_build_object(
      'sourceSessionId', p_source_session_id,
      'variableSetIds', p_variable_set_ids,
      'rigId', p_rig_id,
      'rigVersionId', p_rig_version_id,
      'collisionPolicy', 'later_selected_set_wins'
    ), 1
  );

  PERFORM set_config('opengeni.session_activity_gate_state', 'preparing', true);
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard DEFERRED;
  PERFORM set_config('opengeni.session_activity_gate_state', 'finalizing', true);
  UPDATE workspace_session_activity_revisions counter
  SET revision = counter.revision + 1
  WHERE counter.workspace_id = p_workspace_id
  RETURNING counter.revision INTO destination_activity_revision;
  IF destination_activity_revision IS NULL THEN
    RAISE EXCEPTION 'fork runtime destination activity counter is unavailable'
      USING ERRCODE = '23514';
  END IF;
  UPDATE sessions session_value SET
    activity_revision = destination_activity_revision,
    activity_revision_pending_xid = NULL
  WHERE session_value.account_id = p_account_id
    AND session_value.workspace_id = p_workspace_id
    AND session_value.id = p_destination_session_id
    AND session_value.activity_revision_pending_xid = pg_current_xact_id()::text::bigint;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fork runtime destination activity was not finalized'
      USING ERRCODE = '23514';
  END IF;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard IMMEDIATE;
  PERFORM set_config('opengeni.session_activity_gate_state', '', true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id', '', true);
  RETURN NEXT;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config(
    'opengeni.session_activity_gate_state', coalesce(previous_gate_state, ''), true
  );
  PERFORM set_config(
    'opengeni.session_activity_gate_workspace_id',
    coalesce(previous_gate_workspace, ''), true
  );
  RAISE;
END
$function$;

CREATE OR REPLACE FUNCTION opengeni_private.discard_refused_session_create_v1(p_workspace_id uuid, p_session_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
    DECLARE
      v_account_id uuid := opengeni_private.current_account_id();
      v_key text;
      v_last_sequence integer;
    BEGIN
      IF v_account_id IS NULL
        OR p_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
      THEN
        RAISE EXCEPTION 'discarding a refused session create requires its workspace scope'
          USING ERRCODE = '42501';
      END IF;
      SELECT shell.create_idempotency_key INTO v_key
      FROM sessions shell
      WHERE shell.workspace_id = p_workspace_id AND shell.id = p_session_id
        AND shell.account_id = v_account_id;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      IF v_key IS NULL THEN
        RETURN 'unkeyed';
      END IF;
      -- The key's admission lock, before the row lock, as keyed creates take it.
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtext('session-create:' || p_workspace_id::text || ':' || v_key));
      -- 2091: the shell's event sequence, from its event cursor.
      SELECT coalesce(cursor.last_sequence, 0) INTO v_last_sequence
      FROM sessions shell
      LEFT JOIN session_event_cursors cursor
        ON cursor.account_id = shell.account_id
       AND cursor.workspace_id = shell.workspace_id
       AND cursor.session_id = shell.id
      WHERE shell.workspace_id = p_workspace_id AND shell.id = p_session_id
        AND shell.account_id = v_account_id
        AND shell.create_idempotency_key = v_key
      FOR UPDATE OF shell;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      IF v_last_sequence <> 0
        OR EXISTS (
          SELECT 1 FROM session_events event_row
          WHERE event_row.workspace_id = p_workspace_id AND event_row.session_id = p_session_id)
        OR EXISTS (
          SELECT 1 FROM session_turns turn_row
          WHERE turn_row.workspace_id = p_workspace_id AND turn_row.session_id = p_session_id)
        OR EXISTS (
          SELECT 1 FROM sessions child
          WHERE child.workspace_id = p_workspace_id AND child.parent_session_id = p_session_id)
      THEN
        RETURN 'initialized';
      END IF;
      DELETE FROM sessions shell
      WHERE shell.workspace_id = p_workspace_id AND shell.id = p_session_id;
      DELETE FROM session_create_idempotency_guard ledger
      WHERE ledger.workspace_id = p_workspace_id
        AND ledger.idempotency_key = v_key
        AND ledger.outcome = 'session'
        AND ledger.session_id = p_session_id;
      RETURN 'discarded';
    END
    $function$;

CREATE OR REPLACE FUNCTION fork_session_content(p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid, p_actor_subject_id text, p_destination_workspace_id uuid, p_destination_visibility text, p_workspace_shared_acknowledged boolean, p_operation_key text, p_canonical_request_hash text, p_activation_version integer)
 RETURNS TABLE(operation_id uuid, event_id uuid, event_sequence integer, session_id uuid, workspace_id uuid, visibility text, authority_epoch integer, copied_history_item_count integer, replay boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  actor_membership organization_memberships%ROWTYPE;
  source_session sessions%ROWTYPE;
  destination_row sessions%ROWTYPE;
  fork_same_creator boolean;
  destination_workspace workspaces%ROWTYPE;
  receipt_row session_command_receipts%ROWTYPE;
  destination_session_id uuid;
  history_count integer := 0;
  destination_activity_revision bigint;
  destination_depth integer;
  destination_depth_source text;
  destination_resources jsonb := '[]'::jsonb;
  event_row_id uuid;
  public_destination_visibility text;
  visibility_write_capability_id uuid := gen_random_uuid();
  previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
  previous_gate_state text := current_setting('opengeni.session_activity_gate_state', true);
  previous_gate_workspace text := current_setting(
    'opengeni.session_activity_gate_workspace_id', true
  );
  previous_visibility_capability text := current_setting(
    'opengeni.session_visibility_write_capability', true
  );
BEGIN
  IF p_account_id IS NULL OR p_source_workspace_id IS NULL
    OR p_source_session_id IS NULL OR p_actor_subject_id IS NULL
    OR p_destination_workspace_id IS NULL OR p_destination_visibility IS NULL
    OR p_workspace_shared_acknowledged IS NULL
    OR p_operation_key IS NULL OR p_canonical_request_hash IS NULL
    OR p_activation_version IS NULL
  THEN RAISE EXCEPTION 'session fork requires complete authority'
    USING ERRCODE = '42501'; END IF;
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_source_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
  THEN RAISE EXCEPTION 'session fork authority is invalid'
    USING ERRCODE = '42501'; END IF;
  IF p_destination_workspace_id IS DISTINCT FROM p_source_workspace_id
    OR p_destination_visibility NOT IN ('user_private', 'workspace_shared')
    OR (p_destination_visibility = 'user_private' AND p_workspace_shared_acknowledged)
    OR p_actor_subject_id <> btrim(p_actor_subject_id)
    OR length(p_actor_subject_id) NOT BETWEEN 1 AND 1024
    OR p_operation_key <> btrim(p_operation_key)
    OR length(p_operation_key) NOT BETWEEN 1 AND 1024
    OR p_canonical_request_hash !~ '^[0-9a-f]{64}$'
    OR p_activation_version <> 1
  THEN RAISE EXCEPTION 'session fork request is invalid'
    USING ERRCODE = '22023'; END IF;
  IF nullif(previous_gate_state, '') IS NOT NULL
    OR nullif(previous_gate_workspace, '') IS NOT NULL
  THEN RAISE EXCEPTION 'session fork requires ownership of the activity gate'
    USING ERRCODE = '55000'; END IF;
  IF NOT session_tenancy_product_activated(p_account_id, p_activation_version) THEN
    RAISE EXCEPTION 'session tenancy product surface is not activated for this organization'
      USING ERRCODE = '55000';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || p_account_id::text, 0
  ));

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'session-tenancy:' || p_source_workspace_id::text, 0
  ));

  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    'session_visibility_activation', true);
  SELECT * INTO destination_workspace FROM workspaces workspace_row
  WHERE workspace_row.account_id = p_account_id
    AND workspace_row.id = p_source_workspace_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session fork workspace is unavailable'
    USING ERRCODE = '42501'; END IF;

  SELECT membership.* INTO actor_membership
  FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = p_actor_subject_id
    AND membership.status = 'active'
  FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT (
    actor_membership.personal_workspace_id = p_source_workspace_id
    OR EXISTS (
      SELECT 1 FROM workspace_memberships workspace_membership
      WHERE workspace_membership.account_id = p_account_id
        AND workspace_membership.workspace_id = p_source_workspace_id
        AND workspace_membership.subject_id = p_actor_subject_id
    )
  ) THEN RAISE EXCEPTION 'session fork requires active workspace authority'
    USING ERRCODE = '42501'; END IF;

  -- Resolve an already-applied receipt before inspecting mutable source state.
  -- The same still-authorized workspace actor can therefore recover the exact
  -- destination after a lost response even if the source owner later makes the
  -- source private. A new key still reaches the current source authorization
  -- check below and is denied.
  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
  WHERE receipt.account_id = p_account_id
    AND receipt.workspace_id = p_source_workspace_id
    AND receipt.actor_type = 'human' AND receipt.actor_subject_id = p_actor_subject_id
    AND receipt.actor_attempt_id IS NULL AND receipt.action = 'session.fork'
    AND receipt.target_session_id = p_source_session_id
    AND receipt.target_turn_id IS NULL AND receipt.operation_key = p_operation_key
    AND receipt.result ->> 'status' = 'applied';
  IF receipt_row.canonical_request_hash <> p_canonical_request_hash THEN
    RAISE EXCEPTION 'session fork idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF receipt_row.result ->> 'status' = 'applied' THEN
    operation_id := receipt_row.id;
    event_id := nullif(receipt_row.result ->> 'eventId', '')::uuid;
    event_sequence := (receipt_row.result ->> 'eventSequence')::integer;
    session_id := (receipt_row.result ->> 'sessionId')::uuid;
    workspace_id := (receipt_row.result ->> 'workspaceId')::uuid;
    visibility := receipt_row.result ->> 'visibility'; authority_epoch := 1;
    copied_history_item_count :=
      (receipt_row.result ->> 'copiedHistoryItemCount')::integer;
    replay := true; RETURN NEXT; RETURN;
  END IF;

  -- Product decision, distinct from authority, and the same one migration 0323
  -- makes on the create path: a private destination inside a shared workspace
  -- requires the organization's private-session setting. A personal workspace
  -- is exempt exactly as it is there. This is deliberately placed after the
  -- keyed replay above and before any source read, so a fork that already
  -- committed still replays byte-identically after an owner disables the
  -- setting, while a fresh key fails closed with the same SQLSTATE the create
  -- path raises.
  IF p_destination_visibility = 'user_private'
    AND actor_membership.personal_workspace_id IS DISTINCT FROM p_source_workspace_id
    AND NOT organization_private_sessions_enabled(p_account_id)
  THEN
    RAISE EXCEPTION
      'private sessions are not enabled for this organization''s shared workspaces'
      USING ERRCODE = '55000';
  END IF;

  SELECT session.* INTO source_session FROM sessions session
  WHERE session.account_id = p_account_id
    AND session.workspace_id = p_source_workspace_id
    AND session.id = p_source_session_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session fork source session is unavailable'
    USING ERRCODE = 'P0002'; END IF;
  -- A private source remains owner-only. A workspace-shared source follows
  -- current workspace authority, and the fork becomes a fresh session owned
  -- by the actor. This is what lets any authorized collaborator fork shared
  -- work privately without retaining the source owner's authority.
  IF source_session.visibility = 'user_private' AND (
    source_session.owner_organization_membership_id IS DISTINCT FROM actor_membership.id
    OR source_session.owner_subject_id IS DISTINCT FROM actor_membership.subject_id
  )
  THEN RAISE EXCEPTION 'session fork source session is private'
    USING ERRCODE = '42501'; END IF;

  INSERT INTO session_command_receipts (
    account_id, workspace_id, actor_type, actor_subject_id, action,
    target_session_id, operation_key, canonical_request_hash
  ) VALUES (
    p_account_id, p_source_workspace_id, 'human', p_actor_subject_id,
    'session.fork', p_source_session_id, p_operation_key, p_canonical_request_hash
  ) ON CONFLICT DO NOTHING;
  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
  WHERE receipt.account_id = p_account_id
    AND receipt.workspace_id = p_source_workspace_id
    AND receipt.actor_type = 'human' AND receipt.actor_subject_id = p_actor_subject_id
    AND receipt.actor_attempt_id IS NULL AND receipt.action = 'session.fork'
    AND receipt.target_session_id = p_source_session_id
    AND receipt.target_turn_id IS NULL AND receipt.operation_key = p_operation_key
  FOR UPDATE;
  IF receipt_row.canonical_request_hash <> p_canonical_request_hash THEN
    RAISE EXCEPTION 'session fork idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF receipt_row.result ->> 'status' = 'applied' THEN
    operation_id := receipt_row.id;
    event_id := nullif(receipt_row.result ->> 'eventId', '')::uuid;
    event_sequence := (receipt_row.result ->> 'eventSequence')::integer;
    session_id := (receipt_row.result ->> 'sessionId')::uuid;
    workspace_id := (receipt_row.result ->> 'workspaceId')::uuid;
    visibility := receipt_row.result ->> 'visibility'; authority_epoch := 1;
    copied_history_item_count :=
      (receipt_row.result ->> 'copiedHistoryItemCount')::integer;
    replay := true; RETURN NEXT; RETURN;
  END IF;

  -- The acknowledgement is content-exposure evidence, not a blanket checkbox:
  -- it is required only when private source content crosses into workspace scope.
  IF source_session.visibility = 'user_private'
    AND p_destination_visibility = 'workspace_shared'
    AND NOT p_workspace_shared_acknowledged
  THEN RAISE EXCEPTION 'private-to-workspace fork requires explicit acknowledgement'
    USING ERRCODE = '22023'; END IF;

  PERFORM assert_session_tenancy_quiescent(
    p_account_id, p_source_workspace_id, p_source_session_id, false
  );

  SELECT coalesce(jsonb_agg(
    CASE WHEN resource.value ->> 'connectionType' = 'github_personal'
      THEN resource.value
        - 'provider' - 'connectionType' - 'credentialBindingId' - 'access'
        - 'repositoryId' - 'installationId' - 'projectId' - 'connectionId'
        - 'githubInstallationId' - 'githubRepositoryId'
      ELSE resource.value
        - 'credentialBindingId' - 'connectionId' - 'installationId'
        - 'projectId' - 'githubInstallationId'
    END
    ORDER BY resource.ordinality
  ), '[]'::jsonb) INTO destination_resources
  FROM jsonb_array_elements(source_session.resources)
    WITH ORDINALITY AS resource(value, ordinality);

  DROP TABLE IF EXISTS pg_temp.opengeni_session_fork_history_spool;
  CREATE TEMP TABLE opengeni_session_fork_history_spool (
    position numeric NOT NULL,
    item jsonb NOT NULL, item_ordered json NOT NULL,
    item_codec_version integer,
    active boolean NOT NULL,
    provider_artifact_invalidated_at timestamptz,
    provider_artifact_invalidation_reason text,
    provider_artifact_invalidated_by_attempt_id uuid,
    created_at timestamptz NOT NULL
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.opengeni_session_fork_history_spool (
    position, item, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT source_item.position, source_item.item, source_item.item_ordered,
      source_item.item_codec_version, source_item.active,
      source_item.provider_artifact_invalidated_at,
      source_item.provider_artifact_invalidation_reason,
      source_item.provider_artifact_invalidated_by_attempt_id,
      source_item.created_at
    FROM session_history_items source_item
    WHERE source_item.account_id = p_account_id
      AND source_item.workspace_id = p_source_workspace_id
      AND source_item.session_id = p_source_session_id
    ORDER BY source_item.position;
  GET DIAGNOSTICS history_count = ROW_COUNT;

  SELECT coalesce(
      CASE WHEN (destination_workspace.settings ->> 'maxNestedAgentDepth') ~ '^\d+$'
        THEN (destination_workspace.settings ->> 'maxNestedAgentDepth')::integer END,
      configuration.max_nested_agent_depth
    ),
    CASE WHEN (destination_workspace.settings ->> 'maxNestedAgentDepth') ~ '^\d+$'
      THEN 'workspace' ELSE configuration.policy_source END
  INTO destination_depth, destination_depth_source
  FROM nested_agent_depth_configuration configuration
  WHERE configuration.singleton = true;
  IF destination_depth IS NULL OR destination_depth_source IS NULL THEN
    RAISE EXCEPTION 'session fork destination depth policy is unavailable'
      USING ERRCODE = '55000';
  END IF;

  destination_session_id := gen_random_uuid();
  public_destination_visibility := CASE p_destination_visibility
    WHEN 'user_private' THEN 'private' ELSE 'workspace' END;
  INSERT INTO session_visibility_write_capabilities (
    backend_pid, transaction_id, capability_id
  ) VALUES (pg_backend_pid(), pg_current_xact_id(), visibility_write_capability_id);
  PERFORM set_config('opengeni.session_visibility_write_capability',
    visibility_write_capability_id::text, true);
  PERFORM set_config('opengeni.session_activity_gate_state', 'open', true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id',
    p_source_workspace_id::text, true);

  -- A fork is the same agent as its source. Start from the complete source row
  -- so every agent setting, including columns added later, carries over. Then
  -- replace only what belongs to the new session or to the person who created
  -- the source. session-fork-agent-parity-postgres.test.ts classifies every
  -- column; a new column must be placed on one side or the other.
  destination_row := source_session;
  -- Settings bound to the source's creator personally carry over only when
  -- that same person forks a top-level session they created.
  fork_same_creator := source_session.parent_session_id IS NULL
    AND source_session.created_by_kind = 'subject'
    AND source_session.created_by_subject_id = p_actor_subject_id;

  -- Identity, ownership and provenance of the new session.
  destination_row.id := destination_session_id;
  destination_row.account_id := p_account_id;
  destination_row.workspace_id := p_source_workspace_id;
  destination_row.created_at := now();
  destination_row.updated_at := now();
  destination_row.authority_inserted_at := transaction_timestamp();
  destination_row.created_by_kind := 'subject';
  destination_row.created_by_subject_id := p_actor_subject_id;
  destination_row.created_by_context := jsonb_build_object(
      'fork', true,
      'sourceSessionId', p_source_session_id,
      'sourceAuthorityEpoch', source_session.authority_epoch,
      'sourceVisibility', CASE source_session.visibility
        WHEN 'user_private' THEN 'private' ELSE 'workspace' END,
      'workspaceSharedAcknowledged', p_workspace_shared_acknowledged
    );
  destination_row.owner_organization_membership_id := actor_membership.id;
  destination_row.owner_subject_id := actor_membership.subject_id;
  -- Both visibility columns record the audience the fork's creator asked for;
  -- the source's creation request is its own history.
  destination_row.visibility := p_destination_visibility;
  destination_row.create_requested_visibility := p_destination_visibility;
  destination_row.authority_epoch := 1;
  destination_row.execution_authority_epoch := 1;
  destination_row.forked_from_session_id := p_source_session_id;
  destination_row.forked_from_authority_epoch := source_session.authority_epoch;
  destination_row.forked_from_visibility := source_session.visibility;
  destination_row.forked_at := clock_timestamp();
  destination_row.forked_by_organization_membership_id := actor_membership.id;
  destination_row.create_idempotency_key := NULL;
  destination_row.agent_creation_attempt_id := NULL;
  destination_row.imported_archive_import_id := NULL;
  destination_row.imported_archive_imported_at := NULL;
  destination_row.imported_archive_request_hash := NULL;
  destination_row.imported_archive_subject_id := NULL;
  destination_row.imported_archive_next_offset := NULL;
  -- Historical end-user labels; new sessions never write them.
  destination_row.end_user_source := NULL;
  destination_row.end_user_id := NULL;
  -- A Site audience is derived by the server for a Site conversation itself.
  destination_row.site_id := NULL;
  destination_row.site_access_root_id := NULL;
  destination_row.site_viewer_principal := NULL;
  destination_row.site_owner_subject_id := NULL;
  -- Metadata keeps the agent's settings (model, reasoning, execution policy,
  -- creation configuration). Links to a schedule run, a Site, or this
  -- session's own fork runtime receipt identify the source, not the agent.
  destination_row.metadata := source_session.metadata
    - 'scheduledTaskId' - 'scheduledTaskRunId' - 'opengeniPublishedSite'
    - '_opengeniSiteOrigin' - 'forkRuntimeConfiguration';

  -- A fork is the root of its own tree and keeps the nesting limit the source
  -- chose for itself; otherwise the destination workspace policy applies.
  destination_row.parent_session_id := NULL;
  destination_row.parent_turn_id := NULL;
  destination_row.root_session_id := destination_session_id;
  destination_row.nested_agent_depth := 0;
  destination_row.max_nested_agent_depth_override := CASE
    WHEN source_session.nested_agent_depth_policy_source = 'session'
    THEN source_session.effective_max_nested_agent_depth END;
  destination_row.effective_max_nested_agent_depth :=
    coalesce(destination_row.max_nested_agent_depth_override, destination_depth);
  destination_row.nested_agent_depth_policy_source := CASE
    WHEN destination_row.max_nested_agent_depth_override IS NULL
    THEN destination_depth_source ELSE 'session' END;
  destination_row.nested_agent_depth_policy_session_id := CASE
    WHEN destination_row.max_nested_agent_depth_override IS NULL
    THEN NULL ELSE destination_session_id END;

  -- A new session starts idle in its own sandbox group, with no runs, queue,
  -- controls, waits, archive or measurements of its own yet.
  destination_row.status := 'idle';
  destination_row.temporal_workflow_id := 'session-' || destination_session_id::text;
  destination_row.active_turn_id := NULL;
  destination_row.execution_context_turn_id := NULL;
  destination_row.queue_version := 0;
  destination_row.queue_head_position := 0;
  destination_row.queue_tail_position := 0;
  destination_row.sandbox_group_id := destination_session_id;
  destination_row.active_sandbox_id := NULL;
  destination_row.active_epoch := 0;
  destination_row.working_dir := NULL;
  destination_row.last_input_tokens := NULL;
  destination_row.compact_requested := false;
  destination_row.direct_control_state := 'active';
  destination_row.direct_pause_revision := NULL;
  destination_row.subtree_run_override_revision := NULL;
  destination_row.control_version := 0;
  destination_row.direct_control_reason := NULL;
  destination_row.direct_control_changed_by := NULL;
  destination_row.direct_control_changed_at := NULL;
  destination_row.activity_revision := 0;
  destination_row.activity_revision_pending_xid := NULL;
  destination_row.activity_xid := '0'::xid8;
  destination_row.input_wait_turn_id := NULL;
  destination_row.input_wait_until := NULL;
  destination_row.input_wait_reason := NULL;
  destination_row.input_wait_set_at := NULL;
  destination_row.admission_block := NULL;
  destination_row.content_archive_state := NULL;
  destination_row.content_archive_started_at := NULL;
  destination_row.content_archived_at := NULL;
  destination_row.content_archive := NULL;
  destination_row.content_archive_purged_at := NULL;
  -- Optimistic edit counter of this row's tool policy, not the policy itself.
  destination_row.tool_policy_version := 1;
  destination_row.resources := destination_resources;
  -- Variable Sets are retired; only an explicit fork runtime request may
  -- select runtime setup, and that path now refuses Variable Sets.
  destination_row.variable_set_ids := '[]'::jsonb;
  destination_row.variable_set_id := NULL;
  -- Another person's personal Rig stays with them.
  IF source_session.rig_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM rigs rig_row
    WHERE rig_row.account_id = p_account_id AND rig_row.id = source_session.rig_id
      AND rig_row.authority_scope = 'user'
      AND rig_row.owner_organization_membership_id IS DISTINCT FROM actor_membership.id
  ) THEN
    destination_row.rig_id := NULL;
    destination_row.rig_version_id := NULL;
  END IF;

  -- What the source's creator accepted for the source's first turn stays with
  -- that turn. A fork starts no first turn and accepts no accounts of its own;
  -- each later turn resolves its own sender's connections and accounts.
  destination_row.initial_personal_connection_delegations := '[]'::jsonb;
  destination_row.initial_mcp_account_bindings := '[]'::jsonb;
  destination_row.initial_connection_account_intent := NULL;
  destination_row.initial_personal_resource_attachment_intent := NULL;
  -- Organization and workspace provider-account authority carries over; a
  -- personal pool belongs to the source's creator.
  IF source_session.initial_xai_provider_account_authority_snapshot ->> 'scope' = 'user'
    AND NOT fork_same_creator THEN
    destination_row.initial_xai_provider_account_authority_snapshot :=
      '{"scope":"workspace","version":1}'::jsonb;
  END IF;
  IF source_session.initial_claude_provider_account_authority_snapshot ->> 'scope' = 'user'
    AND NOT fork_same_creator THEN
    destination_row.initial_claude_provider_account_authority_snapshot :=
      '{"scope":"workspace","version":1}'::jsonb;
  END IF;
  -- Agent scope binds to the person creating the session, exactly as create
  -- derives it. A user Memory selector needs that person.
  destination_row.scope_subject_id := CASE
    WHEN p_actor_subject_id ~ '^(user:|external_user:).+' THEN p_actor_subject_id END;
  IF destination_row.memory_scope = 'user' AND destination_row.scope_subject_id IS NULL THEN
    destination_row.memory_scope := 'off';
  END IF;

  INSERT INTO sessions SELECT (destination_row).*;

  -- Session-supplied MCP servers are part of the agent's tools. Headers the
  -- source's creator supplied are their credentials: another person's fork
  -- keeps only servers that carry none (public or connection-resolved ones).
  INSERT INTO session_mcp_servers
  SELECT (jsonb_populate_record(server_row, jsonb_build_object(
    'id', gen_random_uuid(), 'session_id', destination_session_id,
    'created_at', now(), 'updated_at', now()
  ))).*
  FROM session_mcp_servers server_row
  WHERE server_row.account_id = p_account_id
    AND server_row.workspace_id = p_source_workspace_id
    AND server_row.session_id = p_source_session_id
    AND (fork_same_creator OR server_row.headers_encrypted = '{}'::jsonb)
  ORDER BY server_row.created_at, server_row.server_id;

  INSERT INTO session_history_items (
    account_id, workspace_id, session_id, turn_id,
    position, item, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT p_account_id, p_source_workspace_id, destination_session_id, NULL,
      source_item.position, source_item.item, source_item.item_ordered, source_item.item_codec_version,
      source_item.active, source_item.provider_artifact_invalidated_at,
      source_item.provider_artifact_invalidation_reason,
      source_item.provider_artifact_invalidated_by_attempt_id, source_item.created_at
    FROM pg_temp.opengeni_session_fork_history_spool source_item
    ORDER BY source_item.position;

  INSERT INTO session_events (
    account_id, workspace_id, session_id, sequence, type, payload, occurred_at
  ) VALUES (
    p_account_id, p_source_workspace_id, destination_session_id, 1,
    'session.created', jsonb_build_object(
      'forked', true, 'sourceSessionId', p_source_session_id,
      'sourceAuthorityEpoch', source_session.authority_epoch,
      'sourceVisibility', CASE source_session.visibility
        WHEN 'user_private' THEN 'private' ELSE 'workspace' END,
      'visibility', public_destination_visibility,
      'workspaceSharedAcknowledged', p_workspace_shared_acknowledged,
      'copiedHistoryItemCount', history_count
    ), clock_timestamp()
  ) RETURNING id INTO event_row_id;


  INSERT INTO opengeni_private.session_file_attachments
    (account_id,workspace_id,session_id,file_id,accepted_by,accepted_event_id,accepted_at)
  SELECT g.account_id,g.workspace_id,destination_session_id,g.file_id,g.accepted_by,event_row_id,clock_timestamp()
    FROM opengeni_private.session_file_attachments g
    WHERE g.account_id=p_account_id AND g.workspace_id=p_source_workspace_id AND g.session_id=p_source_session_id
    ON CONFLICT DO NOTHING;

  PERFORM set_config('opengeni.session_activity_gate_state', 'preparing', true);
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard DEFERRED;
  PERFORM set_config('opengeni.session_activity_gate_state', 'finalizing', true);
  UPDATE workspace_session_activity_revisions counter
  SET revision = counter.revision + 1
  WHERE counter.workspace_id = p_source_workspace_id
  RETURNING counter.revision INTO destination_activity_revision;
  IF destination_activity_revision IS NULL THEN
    RAISE EXCEPTION 'session fork destination activity counter is unavailable'
      USING ERRCODE = '55000';
  END IF;
  UPDATE sessions destination_session SET
    activity_revision = destination_activity_revision,
    activity_revision_pending_xid = NULL
  WHERE destination_session.id = destination_session_id
    AND destination_session.activity_revision_pending_xid
      = pg_current_xact_id()::text::bigint;
  IF NOT FOUND THEN RAISE EXCEPTION 'session fork activity was not finalized'
    USING ERRCODE = '55000'; END IF;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard IMMEDIATE;

  PERFORM set_config('opengeni.session_activity_gate_state', '', true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id', '', true);
  DELETE FROM session_visibility_write_capabilities capability
  WHERE capability.backend_pid = pg_backend_pid()
    AND capability.transaction_id = pg_current_xact_id()
    AND capability.capability_id = visibility_write_capability_id;
  PERFORM set_config('opengeni.session_visibility_write_capability',
    CASE WHEN previous_visibility_capability IS NULL THEN '' ELSE previous_visibility_capability END,
    true);

  UPDATE session_command_receipts SET result = jsonb_build_object(
    'status', 'applied', 'eventId', event_row_id, 'eventSequence', 1,
    'sessionId', destination_session_id, 'workspaceId', p_source_workspace_id,
    'visibility', p_destination_visibility, 'authorityEpoch', 1,
    'workspaceSharedAcknowledged', p_workspace_shared_acknowledged,
    'copiedHistoryItemCount', history_count
  ), updated_at = clock_timestamp() WHERE id = receipt_row.id;

  operation_id := receipt_row.id; event_id := event_row_id; event_sequence := 1;
  session_id := destination_session_id; workspace_id := p_source_workspace_id;
  visibility := p_destination_visibility; authority_epoch := 1;
  copied_history_item_count := history_count; replay := false;
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    CASE WHEN previous_lifecycle IS NULL THEN '' ELSE previous_lifecycle END, true);
  RETURN NEXT;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    CASE WHEN previous_lifecycle IS NULL THEN '' ELSE previous_lifecycle END, true);
  PERFORM set_config('opengeni.session_activity_gate_state',
    CASE WHEN previous_gate_state IS NULL THEN '' ELSE previous_gate_state END, true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id',
    CASE WHEN previous_gate_workspace IS NULL THEN '' ELSE previous_gate_workspace END, true);
  PERFORM set_config('opengeni.session_visibility_write_capability',
    CASE WHEN previous_visibility_capability IS NULL THEN '' ELSE previous_visibility_capability END,
    true);
  RAISE;
END
$function$;

CREATE OR REPLACE FUNCTION fork_session_content(p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid, p_actor_subject_id text, p_destination_workspace_id uuid, p_destination_visibility text, p_workspace_shared_acknowledged boolean, p_operation_key text, p_canonical_request_hash text, p_activation_version integer, p_source_event_id uuid)
 RETURNS TABLE(operation_id uuid, event_id uuid, event_sequence integer, session_id uuid, workspace_id uuid, visibility text, authority_epoch integer, copied_history_item_count integer, replay boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  selected_event session_events%ROWTYPE;
  selected_turn_id uuid;
  boundary_position numeric;
  boundary_matches integer;
  segment_start numeric;
  latest_reset_kind text;
  latest_reset_position numeric;
  latest_reset_payload jsonb;
  latest_reset_created_at timestamptz;
  later_reset_exists boolean;
  actor_membership organization_memberships%ROWTYPE;
  source_session sessions%ROWTYPE;
  destination_row sessions%ROWTYPE;
  fork_same_creator boolean;
  destination_workspace workspaces%ROWTYPE;
  receipt_row session_command_receipts%ROWTYPE;
  destination_session_id uuid;
  history_count integer := 0;
  destination_activity_revision bigint;
  destination_depth integer;
  destination_depth_source text;
  destination_resources jsonb := '[]'::jsonb;
  event_row_id uuid;
  public_destination_visibility text;
  visibility_write_capability_id uuid := gen_random_uuid();
  previous_lifecycle text := current_setting('opengeni.organization_tenancy_lifecycle', true);
  previous_gate_state text := current_setting('opengeni.session_activity_gate_state', true);
  previous_gate_workspace text := current_setting(
    'opengeni.session_activity_gate_workspace_id', true
  );
  previous_visibility_capability text := current_setting(
    'opengeni.session_visibility_write_capability', true
  );
BEGIN
  IF p_account_id IS NULL OR p_source_workspace_id IS NULL
    OR p_source_session_id IS NULL OR p_actor_subject_id IS NULL
    OR p_destination_workspace_id IS NULL OR p_destination_visibility IS NULL
    OR p_workspace_shared_acknowledged IS NULL
    OR p_operation_key IS NULL OR p_canonical_request_hash IS NULL
    OR p_activation_version IS NULL
  THEN RAISE EXCEPTION 'session fork requires complete authority'
    USING ERRCODE = '42501'; END IF;
  IF p_account_id IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_source_workspace_id IS DISTINCT FROM opengeni_private.current_workspace_id()
    OR p_actor_subject_id IS DISTINCT FROM opengeni_private.current_subject_id()
  THEN RAISE EXCEPTION 'session fork authority is invalid'
    USING ERRCODE = '42501'; END IF;
  IF p_destination_workspace_id IS DISTINCT FROM p_source_workspace_id
    OR p_destination_visibility NOT IN ('user_private', 'workspace_shared')
    OR (p_destination_visibility = 'user_private' AND p_workspace_shared_acknowledged)
    OR p_actor_subject_id <> btrim(p_actor_subject_id)
    OR length(p_actor_subject_id) NOT BETWEEN 1 AND 1024
    OR p_operation_key <> btrim(p_operation_key)
    OR length(p_operation_key) NOT BETWEEN 1 AND 1024
    OR p_canonical_request_hash !~ '^[0-9a-f]{64}$'
    OR p_activation_version <> 1
  THEN RAISE EXCEPTION 'session fork request is invalid'
    USING ERRCODE = '22023'; END IF;
  IF nullif(previous_gate_state, '') IS NOT NULL
    OR nullif(previous_gate_workspace, '') IS NOT NULL
  THEN RAISE EXCEPTION 'session fork requires ownership of the activity gate'
    USING ERRCODE = '55000'; END IF;
  IF NOT session_tenancy_product_activated(p_account_id, p_activation_version) THEN
    RAISE EXCEPTION 'session tenancy product surface is not activated for this organization'
      USING ERRCODE = '55000';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || p_account_id::text, 0
  ));

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'session-tenancy:' || p_source_workspace_id::text, 0
  ));

  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    'session_visibility_activation', true);
  SELECT * INTO destination_workspace FROM workspaces workspace_row
  WHERE workspace_row.account_id = p_account_id
    AND workspace_row.id = p_source_workspace_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session fork workspace is unavailable'
    USING ERRCODE = '42501'; END IF;

  SELECT membership.* INTO actor_membership
  FROM organization_memberships membership
  WHERE membership.account_id = p_account_id
    AND membership.subject_id = p_actor_subject_id
    AND membership.status = 'active'
  FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT (
    actor_membership.personal_workspace_id = p_source_workspace_id
    OR EXISTS (
      SELECT 1 FROM workspace_memberships workspace_membership
      WHERE workspace_membership.account_id = p_account_id
        AND workspace_membership.workspace_id = p_source_workspace_id
        AND workspace_membership.subject_id = p_actor_subject_id
    )
  ) THEN RAISE EXCEPTION 'session fork requires active workspace authority'
    USING ERRCODE = '42501'; END IF;

  -- Resolve an already-applied receipt before inspecting mutable source state.
  -- The same still-authorized workspace actor can therefore recover the exact
  -- destination after a lost response even if the source owner later makes the
  -- source private. A new key still reaches the current source authorization
  -- check below and is denied.
  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
  WHERE receipt.account_id = p_account_id
    AND receipt.workspace_id = p_source_workspace_id
    AND receipt.actor_type = 'human' AND receipt.actor_subject_id = p_actor_subject_id
    AND receipt.actor_attempt_id IS NULL AND receipt.action = 'session.fork'
    AND receipt.target_session_id = p_source_session_id
    AND receipt.target_turn_id IS NULL AND receipt.operation_key = p_operation_key
    AND receipt.result ->> 'status' = 'applied';
  IF receipt_row.canonical_request_hash <> p_canonical_request_hash THEN
    RAISE EXCEPTION 'session fork idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF receipt_row.result ->> 'status' = 'applied' THEN
    operation_id := receipt_row.id;
    event_id := nullif(receipt_row.result ->> 'eventId', '')::uuid;
    event_sequence := (receipt_row.result ->> 'eventSequence')::integer;
    session_id := (receipt_row.result ->> 'sessionId')::uuid;
    workspace_id := (receipt_row.result ->> 'workspaceId')::uuid;
    visibility := receipt_row.result ->> 'visibility'; authority_epoch := 1;
    copied_history_item_count :=
      (receipt_row.result ->> 'copiedHistoryItemCount')::integer;
    replay := true; RETURN NEXT; RETURN;
  END IF;

  -- Product decision, distinct from authority, and the same one migration 0323
  -- makes on the create path: a private destination inside a shared workspace
  -- requires the organization's private-session setting. A personal workspace
  -- is exempt exactly as it is there. This is deliberately placed after the
  -- keyed replay above and before any source read, so a fork that already
  -- committed still replays byte-identically after an owner disables the
  -- setting, while a fresh key fails closed with the same SQLSTATE the create
  -- path raises.
  IF p_destination_visibility = 'user_private'
    AND actor_membership.personal_workspace_id IS DISTINCT FROM p_source_workspace_id
    AND NOT organization_private_sessions_enabled(p_account_id)
  THEN
    RAISE EXCEPTION
      'private sessions are not enabled for this organization''s shared workspaces'
      USING ERRCODE = '55000';
  END IF;

  SELECT session.* INTO source_session FROM sessions session
  WHERE session.account_id = p_account_id
    AND session.workspace_id = p_source_workspace_id
    AND session.id = p_source_session_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'session fork source session is unavailable'
    USING ERRCODE = 'P0002'; END IF;
  -- A private source remains owner-only. A workspace-shared source follows
  -- current workspace authority, and the fork becomes a fresh session owned
  -- by the actor. This is what lets any authorized collaborator fork shared
  -- work privately without retaining the source owner's authority.
  IF source_session.visibility = 'user_private' AND (
    source_session.owner_organization_membership_id IS DISTINCT FROM actor_membership.id
    OR source_session.owner_subject_id IS DISTINCT FROM actor_membership.subject_id
  )
  THEN RAISE EXCEPTION 'session fork source session is private'
    USING ERRCODE = '42501'; END IF;

  INSERT INTO session_command_receipts (
    account_id, workspace_id, actor_type, actor_subject_id, action,
    target_session_id, operation_key, canonical_request_hash
  ) VALUES (
    p_account_id, p_source_workspace_id, 'human', p_actor_subject_id,
    'session.fork', p_source_session_id, p_operation_key, p_canonical_request_hash
  ) ON CONFLICT DO NOTHING;
  SELECT receipt.* INTO receipt_row FROM session_command_receipts receipt
  WHERE receipt.account_id = p_account_id
    AND receipt.workspace_id = p_source_workspace_id
    AND receipt.actor_type = 'human' AND receipt.actor_subject_id = p_actor_subject_id
    AND receipt.actor_attempt_id IS NULL AND receipt.action = 'session.fork'
    AND receipt.target_session_id = p_source_session_id
    AND receipt.target_turn_id IS NULL AND receipt.operation_key = p_operation_key
  FOR UPDATE;
  IF receipt_row.canonical_request_hash <> p_canonical_request_hash THEN
    RAISE EXCEPTION 'session fork idempotency conflict' USING ERRCODE = '23505';
  END IF;
  IF receipt_row.result ->> 'status' = 'applied' THEN
    operation_id := receipt_row.id;
    event_id := nullif(receipt_row.result ->> 'eventId', '')::uuid;
    event_sequence := (receipt_row.result ->> 'eventSequence')::integer;
    session_id := (receipt_row.result ->> 'sessionId')::uuid;
    workspace_id := (receipt_row.result ->> 'workspaceId')::uuid;
    visibility := receipt_row.result ->> 'visibility'; authority_epoch := 1;
    copied_history_item_count :=
      (receipt_row.result ->> 'copiedHistoryItemCount')::integer;
    replay := true; RETURN NEXT; RETURN;
  END IF;

  -- The acknowledgement is content-exposure evidence, not a blanket checkbox:
  -- it is required only when private source content crosses into workspace scope.
  IF source_session.visibility = 'user_private'
    AND p_destination_visibility = 'workspace_shared'
    AND NOT p_workspace_shared_acknowledged
  THEN RAISE EXCEPTION 'private-to-workspace fork requires explicit acknowledgement'
    USING ERRCODE = '22023'; END IF;

  -- Active source work is allowed: the held locks stabilize the selected prefix.

  SELECT coalesce(jsonb_agg(
    CASE WHEN resource.value ->> 'connectionType' = 'github_personal'
      THEN resource.value
        - 'provider' - 'connectionType' - 'credentialBindingId' - 'access'
        - 'repositoryId' - 'installationId' - 'projectId' - 'connectionId'
        - 'githubInstallationId' - 'githubRepositoryId'
      ELSE resource.value
        - 'credentialBindingId' - 'connectionId' - 'installationId'
        - 'projectId' - 'githubInstallationId'
    END
    ORDER BY resource.ordinality
  ), '[]'::jsonb) INTO destination_resources
  FROM jsonb_array_elements(source_session.resources)
    WITH ORDINALITY AS resource(value, ordinality);


  -- Authority, source locks, and keyed replay have already been
  -- established by the unchanged lifecycle prefix. Never infer a history
  -- boundary from timestamp order or manufacture model input from audit events.
  SELECT event.* INTO selected_event FROM session_events event
    WHERE event.account_id = p_account_id
      AND event.workspace_id = p_source_workspace_id
      AND event.session_id = p_source_session_id AND event.id = p_source_event_id
      AND event.type IN ('user.message', 'agent.message.completed');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The selected message is not available for forking' USING ERRCODE = '22023';
  END IF;
  IF selected_event.type = 'user.message' THEN
    SELECT turn.id INTO selected_turn_id FROM session_turns turn
      WHERE turn.account_id = p_account_id AND turn.workspace_id = p_source_workspace_id
        AND turn.session_id = p_source_session_id AND turn.trigger_event_id = selected_event.id;
    SELECT min(history.position), count(*) INTO boundary_position, boundary_matches
      FROM session_history_items history
      WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id AND history.turn_id = selected_turn_id
        AND history.item ->> 'role' = 'user'
        AND NOT EXISTS (SELECT 1 FROM session_events summary_event
          WHERE summary_event.account_id = p_account_id
            AND summary_event.workspace_id = p_source_workspace_id
            AND summary_event.session_id = p_source_session_id
            AND summary_event.type = 'session.context.compacted'
            AND summary_event.payload ->> 'summaryPosition' = history.position::text)
        AND NOT EXISTS (SELECT 1 FROM session_history_items earlier_user
          WHERE earlier_user.account_id = history.account_id
            AND earlier_user.workspace_id = history.workspace_id
            AND earlier_user.session_id = history.session_id
            AND earlier_user.turn_id = selected_turn_id
            AND earlier_user.item ->> 'role' = 'user'
            AND earlier_user.position < history.position);
  ELSE
    SELECT min(history.position), count(*) INTO boundary_position, boundary_matches
      FROM session_history_items history
      WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id AND history.turn_id = selected_event.turn_id
        AND history.item ->> 'role' = 'assistant'
        AND CASE WHEN jsonb_typeof(history.item -> 'content') = 'array' THEN
          (SELECT string_agg(part.value ->> 'text', '' ORDER BY part.ordinality)
           FROM jsonb_array_elements(history.item -> 'content') WITH ORDINALITY part(value, ordinality)
           WHERE part.value ->> 'type' IN ('output_text', 'text'))
          ELSE history.item ->> 'content' END = selected_event.payload ->> 'text';
  END IF;
  IF coalesce(boundary_matches, 0) = 0
    AND selected_event.type = 'agent.message.completed'
    AND starts_with(selected_event.payload ->> 'messageId', 'wait_for_input:reply:')
  THEN
    -- A wait_for_input reply: its text is the wait call's `reply` argument.
    SELECT result_item.position, 1 INTO boundary_position, boundary_matches
    FROM session_history_items call_item
    JOIN session_history_items result_item
      ON result_item.account_id = call_item.account_id
      AND result_item.workspace_id = call_item.workspace_id
      AND result_item.session_id = call_item.session_id
      AND result_item.position > call_item.position
      AND result_item.item ->> 'type' IN ('function_call_result', 'function_call_output')
      AND coalesce(result_item.item ->> 'callId', result_item.item ->> 'call_id')
        = coalesce(call_item.item ->> 'callId', call_item.item ->> 'call_id')
    WHERE call_item.account_id = p_account_id
      AND call_item.workspace_id = p_source_workspace_id
      AND call_item.session_id = p_source_session_id
      AND call_item.turn_id = selected_event.turn_id
      AND call_item.item ->> 'type' = 'function_call'
      AND (call_item.item ->> 'name' = 'wait_for_input'
        OR right(call_item.item ->> 'name', length('__wait_for_input')) = '__wait_for_input')
      AND coalesce(call_item.item ->> 'callId', call_item.item ->> 'call_id') IS NOT NULL
      -- CASE keeps the cast from running on arguments that are not JSON.
      AND CASE WHEN pg_input_is_valid(call_item.item ->> 'arguments', 'jsonb')
        THEN (call_item.item ->> 'arguments')::jsonb ->> 'reply' END
        = selected_event.payload ->> 'text'
    ORDER BY call_item.position DESC, result_item.position
    LIMIT 1;
  END IF;
  IF boundary_matches <> 1 OR boundary_position IS NULL THEN
    RAISE EXCEPTION 'This message has no unambiguous retained conversation boundary' USING ERRCODE = '22023';
  END IF;
  -- The history live at the boundary starts at the latest context reset
  -- positioned at or before it (see migration 0778).
  SELECT reset.kind, reset.position, reset.payload, reset.created_at
    INTO latest_reset_kind, latest_reset_position, latest_reset_payload, latest_reset_created_at
  FROM (
    SELECT 'compaction' AS kind, summary_history.position, compaction_event.payload,
      summary_history.created_at
    FROM session_events compaction_event
    JOIN session_history_items summary_history
      ON summary_history.account_id = compaction_event.account_id
      AND summary_history.workspace_id = compaction_event.workspace_id
      AND summary_history.session_id = compaction_event.session_id
      AND summary_history.position::text = compaction_event.payload ->> 'summaryPosition'
    WHERE compaction_event.account_id = p_account_id
      AND compaction_event.workspace_id = p_source_workspace_id
      AND compaction_event.session_id = p_source_session_id
      AND compaction_event.type = 'session.context.compacted'
      AND summary_history.position <= boundary_position
    UNION ALL
    SELECT 'clear', marker_history.position, clear_event.payload, marker_history.created_at
    FROM session_events clear_event
    JOIN session_history_items marker_history
      ON marker_history.account_id = clear_event.account_id
      AND marker_history.workspace_id = clear_event.workspace_id
      AND marker_history.session_id = clear_event.session_id
      AND marker_history.position::text = clear_event.payload ->> 'markerPosition'
    WHERE clear_event.account_id = p_account_id
      AND clear_event.workspace_id = p_source_workspace_id
      AND clear_event.session_id = p_source_session_id
      AND clear_event.type = 'session.context.cleared'
      AND marker_history.position <= boundary_position
  ) reset
  ORDER BY reset.position DESC
  LIMIT 1;
  IF latest_reset_kind IS NULL THEN
    segment_start := '-Infinity'::numeric;
  ELSIF latest_reset_kind = 'clear' THEN
    segment_start := latest_reset_position;
  ELSIF jsonb_typeof(latest_reset_payload -> 'replacementFromPosition') = 'number' THEN
    segment_start := (latest_reset_payload ->> 'replacementFromPosition')::numeric;
  ELSE
    -- An earlier receipt: the replacement rows share the summary's insert
    -- transaction, positioned after every row that existed before it. This
    -- identifies that transaction's rows; it never orders rows by time.
    SELECT coalesce(floor(max(earlier.position)) + 1, 0) INTO segment_start
    FROM session_history_items earlier
    WHERE earlier.account_id = p_account_id AND earlier.workspace_id = p_source_workspace_id
      AND earlier.session_id = p_source_session_id
      AND earlier.position < latest_reset_position
      AND earlier.created_at <> latest_reset_created_at;
  END IF;
  later_reset_exists := EXISTS (
    SELECT 1 FROM session_events reset_event
    JOIN session_history_items reset_history
      ON reset_history.account_id = reset_event.account_id
      AND reset_history.workspace_id = reset_event.workspace_id
      AND reset_history.session_id = reset_event.session_id
      AND reset_history.position::text = CASE reset_event.type
        WHEN 'session.context.compacted' THEN reset_event.payload ->> 'summaryPosition'
        ELSE reset_event.payload ->> 'markerPosition' END
    WHERE reset_event.account_id = p_account_id
      AND reset_event.workspace_id = p_source_workspace_id
      AND reset_event.session_id = p_source_session_id
      AND reset_event.type IN ('session.context.compacted', 'session.context.cleared')
      AND reset_history.position > boundary_position
  );
  -- Fail closed unless the retained rows prove exactly that live history.
  IF (latest_reset_kind = 'compaction' AND (
      latest_reset_position <> trunc(latest_reset_position)
      OR segment_start > latest_reset_position))
    OR EXISTS (SELECT 1 FROM session_history_items history
      WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id
        AND history.active AND history.position < segment_start)
    OR EXISTS (SELECT 1 FROM session_history_items history
    WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
      AND history.session_id = p_source_session_id
      AND history.position >= segment_start
      AND history.position <= boundary_position
      AND ((NOT history.active AND NOT later_reset_exists)
        OR (history.position <> trunc(history.position) AND NOT ((
          history.item ->> 'type' = 'message'
          AND history.item ->> 'role' = 'developer'
          AND jsonb_typeof(history.item -> 'content') = 'string'
          AND ((starts_with(history.item ->> 'content', E'<opengeni_skill_catalog>\n') AND right(history.item ->> 'content', length(E'\n</opengeni_skill_catalog>')) = E'\n</opengeni_skill_catalog>') OR (starts_with(history.item ->> 'content', E'<opengeni_workspace_governance>\n') AND right(history.item ->> 'content', length(E'\n</opengeni_workspace_governance>')) = E'\n</opengeni_workspace_governance>'))
          AND TRUE
        ) IS TRUE) AND (
          history.item ->> 'type' = 'unknown'
          AND history.item #> '{opengeniReasoningConfiguration,version}' = '1'::jsonb
          AND history.item #>> '{opengeniReasoningConfiguration,baselineEffort}'
            IN ('low', 'medium', 'high', 'xhigh', 'max')
          AND history.item #>> '{opengeniReasoningConfiguration,effort}'
            IN ('low', 'medium', 'high', 'xhigh', 'max')
          AND jsonb_typeof(history.item #> '{opengeniReasoningConfiguration,turnId}') = 'string'
          AND history.item #>> '{providerData,type}' = 'configuration_update'
          AND history.item #>> '{providerData,reasoning,effort}' =
            history.item #>> '{opengeniReasoningConfiguration,effort}'
        ) IS NOT TRUE)
        OR (history.item ->> 'type' = 'compaction' AND NOT EXISTS (
      SELECT 1 FROM session_events compaction_event
      WHERE compaction_event.account_id = p_account_id
        AND compaction_event.workspace_id = p_source_workspace_id
        AND compaction_event.session_id = p_source_session_id
        AND compaction_event.type = 'session.context.compacted'
        AND compaction_event.payload ->> 'summaryPosition' = history.position::text
    )))) THEN
    RAISE EXCEPTION 'Forking at a message is unavailable after conversation compaction' USING ERRCODE = '22023';
  END IF;
  -- A selected assistant message must not split an in-flight tool exchange.
  IF EXISTS (
    WITH prefix AS (
      SELECT history.position, history.item ->> 'type' AS item_type,
        (SELECT identity.value #>> '{}' FROM (VALUES
          (1, history.item -> 'callId'), (2, history.item -> 'call_id'),
          (3, history.item #> '{providerData,callId}'),
          (4, history.item #> '{providerData,call_id}'), (5, history.item -> 'id')
        ) AS identity(priority, value)
        WHERE jsonb_typeof(identity.value) = 'string' AND identity.value #>> '{}' <> ''
        ORDER BY identity.priority LIMIT 1) AS call_id
      FROM session_history_items history
      WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id
        AND history.position >= segment_start AND history.position <= boundary_position
    )
    SELECT 1 FROM prefix call
    WHERE call.item_type IN ('function_call', 'computer_call', 'shell_call', 'apply_patch_call', 'tool_search_call')
      AND NOT EXISTS (SELECT 1 FROM prefix result
        WHERE result.position > call.position AND result.call_id = call.call_id
          AND result.item_type = ANY (CASE call.item_type
            WHEN 'function_call' THEN ARRAY['function_call_result', 'function_call_output']
            WHEN 'computer_call' THEN ARRAY['computer_call_result', 'computer_call_output']
            WHEN 'shell_call' THEN ARRAY['shell_call_output']
            WHEN 'apply_patch_call' THEN ARRAY['apply_patch_call_output']
            WHEN 'tool_search_call' THEN ARRAY['tool_search_output']
          END))
  ) THEN
    RAISE EXCEPTION 'This message splits an unfinished tool exchange' USING ERRCODE = '22023';
  END IF;
  DROP TABLE IF EXISTS pg_temp.opengeni_session_fork_history_spool;

  CREATE TEMP TABLE opengeni_session_fork_history_spool (
    position numeric NOT NULL,
    item jsonb NOT NULL, item_ordered json NOT NULL,
    item_codec_version integer,
    active boolean NOT NULL,
    provider_artifact_invalidated_at timestamptz,
    provider_artifact_invalidation_reason text,
    provider_artifact_invalidated_by_attempt_id uuid,
    created_at timestamptz NOT NULL
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.opengeni_session_fork_history_spool (
    position, item, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT source_item.position, source_item.item, source_item.item_ordered,
      source_item.item_codec_version, true,
      source_item.provider_artifact_invalidated_at,
      source_item.provider_artifact_invalidation_reason,
      source_item.provider_artifact_invalidated_by_attempt_id,
      source_item.created_at
    FROM session_history_items source_item
    WHERE source_item.account_id = p_account_id
      AND source_item.workspace_id = p_source_workspace_id
      AND source_item.session_id = p_source_session_id
      AND source_item.position >= segment_start
      AND source_item.position <= boundary_position
    ORDER BY source_item.position;
  GET DIAGNOSTICS history_count = ROW_COUNT;

  SELECT coalesce(
      CASE WHEN (destination_workspace.settings ->> 'maxNestedAgentDepth') ~ '^\d+$'
        THEN (destination_workspace.settings ->> 'maxNestedAgentDepth')::integer END,
      configuration.max_nested_agent_depth
    ),
    CASE WHEN (destination_workspace.settings ->> 'maxNestedAgentDepth') ~ '^\d+$'
      THEN 'workspace' ELSE configuration.policy_source END
  INTO destination_depth, destination_depth_source
  FROM nested_agent_depth_configuration configuration
  WHERE configuration.singleton = true;
  IF destination_depth IS NULL OR destination_depth_source IS NULL THEN
    RAISE EXCEPTION 'session fork destination depth policy is unavailable'
      USING ERRCODE = '55000';
  END IF;

  destination_session_id := gen_random_uuid();
  public_destination_visibility := CASE p_destination_visibility
    WHEN 'user_private' THEN 'private' ELSE 'workspace' END;
  INSERT INTO session_visibility_write_capabilities (
    backend_pid, transaction_id, capability_id
  ) VALUES (pg_backend_pid(), pg_current_xact_id(), visibility_write_capability_id);
  PERFORM set_config('opengeni.session_visibility_write_capability',
    visibility_write_capability_id::text, true);
  PERFORM set_config('opengeni.session_activity_gate_state', 'open', true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id',
    p_source_workspace_id::text, true);

  -- A fork is the same agent as its source. Start from the complete source row
  -- so every agent setting, including columns added later, carries over. Then
  -- replace only what belongs to the new session or to the person who created
  -- the source. session-fork-agent-parity-postgres.test.ts classifies every
  -- column; a new column must be placed on one side or the other.
  destination_row := source_session;
  -- Settings bound to the source's creator personally carry over only when
  -- that same person forks a top-level session they created.
  fork_same_creator := source_session.parent_session_id IS NULL
    AND source_session.created_by_kind = 'subject'
    AND source_session.created_by_subject_id = p_actor_subject_id;

  -- Identity, ownership and provenance of the new session.
  destination_row.id := destination_session_id;
  destination_row.account_id := p_account_id;
  destination_row.workspace_id := p_source_workspace_id;
  destination_row.created_at := now();
  destination_row.updated_at := now();
  destination_row.authority_inserted_at := transaction_timestamp();
  destination_row.created_by_kind := 'subject';
  destination_row.created_by_subject_id := p_actor_subject_id;
  destination_row.created_by_context := jsonb_build_object(
      'fork', true,
      'sourceSessionId', p_source_session_id, 'sourceEventId', p_source_event_id,
      'sourceAuthorityEpoch', source_session.authority_epoch,
      'sourceVisibility', CASE source_session.visibility
        WHEN 'user_private' THEN 'private' ELSE 'workspace' END,
      'workspaceSharedAcknowledged', p_workspace_shared_acknowledged
    );
  destination_row.owner_organization_membership_id := actor_membership.id;
  destination_row.owner_subject_id := actor_membership.subject_id;
  -- Both visibility columns record the audience the fork's creator asked for;
  -- the source's creation request is its own history.
  destination_row.visibility := p_destination_visibility;
  destination_row.create_requested_visibility := p_destination_visibility;
  destination_row.authority_epoch := 1;
  destination_row.execution_authority_epoch := 1;
  destination_row.forked_from_session_id := p_source_session_id;
  destination_row.forked_from_authority_epoch := source_session.authority_epoch;
  destination_row.forked_from_visibility := source_session.visibility;
  destination_row.forked_at := clock_timestamp();
  destination_row.forked_by_organization_membership_id := actor_membership.id;
  destination_row.create_idempotency_key := NULL;
  destination_row.agent_creation_attempt_id := NULL;
  destination_row.imported_archive_import_id := NULL;
  destination_row.imported_archive_imported_at := NULL;
  destination_row.imported_archive_request_hash := NULL;
  destination_row.imported_archive_subject_id := NULL;
  destination_row.imported_archive_next_offset := NULL;
  -- Historical end-user labels; new sessions never write them.
  destination_row.end_user_source := NULL;
  destination_row.end_user_id := NULL;
  -- A Site audience is derived by the server for a Site conversation itself.
  destination_row.site_id := NULL;
  destination_row.site_access_root_id := NULL;
  destination_row.site_viewer_principal := NULL;
  destination_row.site_owner_subject_id := NULL;
  -- Metadata keeps the agent's settings (model, reasoning, execution policy,
  -- creation configuration). Links to a schedule run, a Site, or this
  -- session's own fork runtime receipt identify the source, not the agent.
  destination_row.metadata := source_session.metadata
    - 'scheduledTaskId' - 'scheduledTaskRunId' - 'opengeniPublishedSite'
    - '_opengeniSiteOrigin' - 'forkRuntimeConfiguration';

  -- A fork is the root of its own tree and keeps the nesting limit the source
  -- chose for itself; otherwise the destination workspace policy applies.
  destination_row.parent_session_id := NULL;
  destination_row.parent_turn_id := NULL;
  destination_row.root_session_id := destination_session_id;
  destination_row.nested_agent_depth := 0;
  destination_row.max_nested_agent_depth_override := CASE
    WHEN source_session.nested_agent_depth_policy_source = 'session'
    THEN source_session.effective_max_nested_agent_depth END;
  destination_row.effective_max_nested_agent_depth :=
    coalesce(destination_row.max_nested_agent_depth_override, destination_depth);
  destination_row.nested_agent_depth_policy_source := CASE
    WHEN destination_row.max_nested_agent_depth_override IS NULL
    THEN destination_depth_source ELSE 'session' END;
  destination_row.nested_agent_depth_policy_session_id := CASE
    WHEN destination_row.max_nested_agent_depth_override IS NULL
    THEN NULL ELSE destination_session_id END;

  -- A new session starts idle in its own sandbox group, with no runs, queue,
  -- controls, waits, archive or measurements of its own yet.
  destination_row.status := 'idle';
  destination_row.temporal_workflow_id := 'session-' || destination_session_id::text;
  destination_row.active_turn_id := NULL;
  destination_row.execution_context_turn_id := NULL;
  destination_row.queue_version := 0;
  destination_row.queue_head_position := 0;
  destination_row.queue_tail_position := 0;
  destination_row.sandbox_group_id := destination_session_id;
  destination_row.active_sandbox_id := NULL;
  destination_row.active_epoch := 0;
  destination_row.working_dir := NULL;
  destination_row.last_input_tokens := NULL;
  destination_row.compact_requested := false;
  destination_row.direct_control_state := 'active';
  destination_row.direct_pause_revision := NULL;
  destination_row.subtree_run_override_revision := NULL;
  destination_row.control_version := 0;
  destination_row.direct_control_reason := NULL;
  destination_row.direct_control_changed_by := NULL;
  destination_row.direct_control_changed_at := NULL;
  destination_row.activity_revision := 0;
  destination_row.activity_revision_pending_xid := NULL;
  destination_row.activity_xid := '0'::xid8;
  destination_row.input_wait_turn_id := NULL;
  destination_row.input_wait_until := NULL;
  destination_row.input_wait_reason := NULL;
  destination_row.input_wait_set_at := NULL;
  destination_row.admission_block := NULL;
  destination_row.content_archive_state := NULL;
  destination_row.content_archive_started_at := NULL;
  destination_row.content_archived_at := NULL;
  destination_row.content_archive := NULL;
  destination_row.content_archive_purged_at := NULL;
  -- Optimistic edit counter of this row's tool policy, not the policy itself.
  destination_row.tool_policy_version := 1;
  destination_row.resources := destination_resources;
  -- Variable Sets are retired; only an explicit fork runtime request may
  -- select runtime setup, and that path now refuses Variable Sets.
  destination_row.variable_set_ids := '[]'::jsonb;
  destination_row.variable_set_id := NULL;
  -- Another person's personal Rig stays with them.
  IF source_session.rig_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM rigs rig_row
    WHERE rig_row.account_id = p_account_id AND rig_row.id = source_session.rig_id
      AND rig_row.authority_scope = 'user'
      AND rig_row.owner_organization_membership_id IS DISTINCT FROM actor_membership.id
  ) THEN
    destination_row.rig_id := NULL;
    destination_row.rig_version_id := NULL;
  END IF;

  -- What the source's creator accepted for the source's first turn stays with
  -- that turn. A fork starts no first turn and accepts no accounts of its own;
  -- each later turn resolves its own sender's connections and accounts.
  destination_row.initial_personal_connection_delegations := '[]'::jsonb;
  destination_row.initial_mcp_account_bindings := '[]'::jsonb;
  destination_row.initial_connection_account_intent := NULL;
  destination_row.initial_personal_resource_attachment_intent := NULL;
  -- Organization and workspace provider-account authority carries over; a
  -- personal pool belongs to the source's creator.
  IF source_session.initial_xai_provider_account_authority_snapshot ->> 'scope' = 'user'
    AND NOT fork_same_creator THEN
    destination_row.initial_xai_provider_account_authority_snapshot :=
      '{"scope":"workspace","version":1}'::jsonb;
  END IF;
  IF source_session.initial_claude_provider_account_authority_snapshot ->> 'scope' = 'user'
    AND NOT fork_same_creator THEN
    destination_row.initial_claude_provider_account_authority_snapshot :=
      '{"scope":"workspace","version":1}'::jsonb;
  END IF;
  -- Agent scope binds to the person creating the session, exactly as create
  -- derives it. A user Memory selector needs that person.
  destination_row.scope_subject_id := CASE
    WHEN p_actor_subject_id ~ '^(user:|external_user:).+' THEN p_actor_subject_id END;
  IF destination_row.memory_scope = 'user' AND destination_row.scope_subject_id IS NULL THEN
    destination_row.memory_scope := 'off';
  END IF;

  INSERT INTO sessions SELECT (destination_row).*;

  -- Session-supplied MCP servers are part of the agent's tools. Headers the
  -- source's creator supplied are their credentials: another person's fork
  -- keeps only servers that carry none (public or connection-resolved ones).
  INSERT INTO session_mcp_servers
  SELECT (jsonb_populate_record(server_row, jsonb_build_object(
    'id', gen_random_uuid(), 'session_id', destination_session_id,
    'created_at', now(), 'updated_at', now()
  ))).*
  FROM session_mcp_servers server_row
  WHERE server_row.account_id = p_account_id
    AND server_row.workspace_id = p_source_workspace_id
    AND server_row.session_id = p_source_session_id
    AND (fork_same_creator OR server_row.headers_encrypted = '{}'::jsonb)
  ORDER BY server_row.created_at, server_row.server_id;

  INSERT INTO session_history_items (
    account_id, workspace_id, session_id, turn_id,
    position, item, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT p_account_id, p_source_workspace_id, destination_session_id, NULL,
      source_item.position, source_item.item, source_item.item_ordered, source_item.item_codec_version,
      source_item.active, source_item.provider_artifact_invalidated_at,
      source_item.provider_artifact_invalidation_reason,
      source_item.provider_artifact_invalidated_by_attempt_id, source_item.created_at
    FROM pg_temp.opengeni_session_fork_history_spool source_item
    ORDER BY source_item.position;

  INSERT INTO session_events (
    account_id, workspace_id, session_id, sequence, type, payload, occurred_at
  ) VALUES (
    p_account_id, p_source_workspace_id, destination_session_id, 1,
    'session.created', jsonb_build_object(
      'forked', true, 'sourceSessionId', p_source_session_id, 'sourceEventId', p_source_event_id,
      'sourceAuthorityEpoch', source_session.authority_epoch,
      'sourceVisibility', CASE source_session.visibility
        WHEN 'user_private' THEN 'private' ELSE 'workspace' END,
      'visibility', public_destination_visibility,
      'workspaceSharedAcknowledged', p_workspace_shared_acknowledged,
      'copiedHistoryItemCount', history_count
    ), clock_timestamp()
  ) RETURNING id INTO event_row_id;


  INSERT INTO opengeni_private.session_file_attachments
    (account_id,workspace_id,session_id,file_id,accepted_by,accepted_event_id,accepted_at)
  SELECT g.account_id,g.workspace_id,destination_session_id,g.file_id,g.accepted_by,event_row_id,clock_timestamp()
    FROM opengeni_private.session_file_attachments g
    WHERE g.account_id=p_account_id AND g.workspace_id=p_source_workspace_id AND g.session_id=p_source_session_id

      AND EXISTS (SELECT 1 FROM session_events e WHERE e.id=g.accepted_event_id
        AND e.account_id=p_account_id AND e.workspace_id=p_source_workspace_id
        AND e.session_id=p_source_session_id AND e.sequence<=selected_event.sequence)
    ON CONFLICT DO NOTHING;

  PERFORM set_config('opengeni.session_activity_gate_state', 'preparing', true);
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard DEFERRED;
  PERFORM set_config('opengeni.session_activity_gate_state', 'finalizing', true);
  UPDATE workspace_session_activity_revisions counter
  SET revision = counter.revision + 1
  WHERE counter.workspace_id = p_source_workspace_id
  RETURNING counter.revision INTO destination_activity_revision;
  IF destination_activity_revision IS NULL THEN
    RAISE EXCEPTION 'session fork destination activity counter is unavailable'
      USING ERRCODE = '55000';
  END IF;
  UPDATE sessions destination_session SET
    activity_revision = destination_activity_revision,
    activity_revision_pending_xid = NULL
  WHERE destination_session.id = destination_session_id
    AND destination_session.activity_revision_pending_xid
      = pg_current_xact_id()::text::bigint;
  IF NOT FOUND THEN RAISE EXCEPTION 'session fork activity was not finalized'
    USING ERRCODE = '55000'; END IF;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard IMMEDIATE;

  PERFORM set_config('opengeni.session_activity_gate_state', '', true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id', '', true);
  DELETE FROM session_visibility_write_capabilities capability
  WHERE capability.backend_pid = pg_backend_pid()
    AND capability.transaction_id = pg_current_xact_id()
    AND capability.capability_id = visibility_write_capability_id;
  PERFORM set_config('opengeni.session_visibility_write_capability',
    CASE WHEN previous_visibility_capability IS NULL THEN '' ELSE previous_visibility_capability END,
    true);

  UPDATE session_command_receipts SET result = jsonb_build_object(
    'status', 'applied', 'eventId', event_row_id, 'eventSequence', 1,
    'sessionId', destination_session_id, 'workspaceId', p_source_workspace_id,
    'visibility', p_destination_visibility, 'authorityEpoch', 1,
    'workspaceSharedAcknowledged', p_workspace_shared_acknowledged,
    'copiedHistoryItemCount', history_count
  ), updated_at = clock_timestamp() WHERE id = receipt_row.id;

  operation_id := receipt_row.id; event_id := event_row_id; event_sequence := 1;
  session_id := destination_session_id; workspace_id := p_source_workspace_id;
  visibility := p_destination_visibility; authority_epoch := 1;
  copied_history_item_count := history_count; replay := false;
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    CASE WHEN previous_lifecycle IS NULL THEN '' ELSE previous_lifecycle END, true);
  RETURN NEXT;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    CASE WHEN previous_lifecycle IS NULL THEN '' ELSE previous_lifecycle END, true);
  PERFORM set_config('opengeni.session_activity_gate_state',
    CASE WHEN previous_gate_state IS NULL THEN '' ELSE previous_gate_state END, true);
  PERFORM set_config('opengeni.session_activity_gate_workspace_id',
    CASE WHEN previous_gate_workspace IS NULL THEN '' ELSE previous_gate_workspace END, true);
  PERFORM set_config('opengeni.session_visibility_write_capability',
    CASE WHEN previous_visibility_capability IS NULL THEN '' ELSE previous_visibility_capability END,
    true);
  RAISE;
END
$function$;

CREATE OR REPLACE FUNCTION workspace_membership_removal_command(p_command jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE

  previous_membership_lifecycle text := pg_catalog.current_setting('opengeni.organization_tenancy_lifecycle', true);
  removal_fenced_access_id uuid;
  account_id_value uuid := nullif(p_command ->> 'organizationId', '')::uuid;
  workspace_id_value uuid := nullif(p_command ->> 'workspaceId', '')::uuid;
  actor_subject text := p_command ->> 'actorSubjectId';
  target_subject text := p_command ->> 'targetSubjectId';
  operation_id_value uuid := nullif(p_command ->> 'operationId', '')::uuid;
  input_hash_value text;
  target_membership_id uuid;
  membership_row_id uuid;
  now_value timestamptz := pg_catalog.clock_timestamp();
  affected_session_ids uuid[] := ARRAY[]::uuid[];
  affected_realtime_ids uuid[] := ARRAY[]::uuid[];
  cancelled_turn_ids uuid[] := ARRAY[]::uuid[];
  cancelled_turn record;
  cancelled_request record;
  cancelled_sequence bigint;
  cancelled_association text;
  settled_update_ids uuid[];
  settled_history_item_id uuid;
  interruption_operation_id uuid;
  visibility_capability_id uuid;
  activity_revision_value bigint;
  previous_workspace text := pg_catalog.current_setting('opengeni.workspace_id', true);
  previous_visibility_capability text := pg_catalog.current_setting(
    'opengeni.session_visibility_write_capability', true
  );
  previous_activity_gate_state text := pg_catalog.current_setting(
    'opengeni.session_activity_gate_state', true
  );
  previous_activity_gate_workspace text := pg_catalog.current_setting(
    'opengeni.session_activity_gate_workspace_id', true
  );
BEGIN

  PERFORM pg_catalog.set_config('opengeni.organization_tenancy_lifecycle', 'organization_membership_lifecycle', true);
  removal_fenced_access_id := opengeni_private.open_session_tenancy_fenced_access(session_tenancy_fence_target_schema());
  IF p_command IS NULL
    OR (p_command ->> 'action') IS DISTINCT FROM 'remove'
    OR account_id_value IS NULL
    OR workspace_id_value IS NULL
    OR actor_subject IS NULL
    OR target_subject IS NULL
    OR operation_id_value IS NULL
    OR actor_subject IS DISTINCT FROM opengeni_private.current_subject_id()
    OR account_id_value IS DISTINCT FROM opengeni_private.current_account_id()
  THEN
    RAISE EXCEPTION 'workspace membership removal authority is invalid'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || account_id_value::text, 0
  ));
  PERFORM acquire_session_tenancy_fence(workspace_id_value);

  input_hash_value := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_command::text, 'UTF8')), 'hex'
  );
  PERFORM 1 FROM workspaces workspace
  WHERE workspace.account_id = account_id_value AND workspace.id = workspace_id_value;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'P0002';
  END IF;

  -- The command runs after the application settled the target's pending
  -- protocol state and finalized that workspace activity gate. Its own gated
  -- session writes need the commit guards DEFERRED again (exactly the 0275
  -- wrapper's reasoning).
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard DEFERRED;

  -- The personal-state fence the pre-0278 delete path took: session listing
  -- takes its shared counterpart and pin mutation the same exclusive one, so
  -- a racing snapshot/pin writer cannot recreate personal rows after this
  -- cleanup. Same key derivation as lockSessionPersonalStateExclusive.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'session-personal-state:' || workspace_id_value::text || ':' || target_subject, 0
  ));

  visibility_capability_id := pg_catalog.gen_random_uuid();
  INSERT INTO session_visibility_write_capabilities (
    backend_pid, transaction_id, capability_id
  ) VALUES (
    pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
    visibility_capability_id
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_visibility_write_capability',
    visibility_capability_id::text, true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', workspace_id_value::text, true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_state', 'open', true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_workspace_id', workspace_id_value::text, true
  );

  -- Canonical lock prefix for this workspace, then the exact affected rows.
  PERFORM 1 FROM workspace_inference_controls control
  WHERE control.account_id = account_id_value
    AND control.workspace_id = workspace_id_value
  FOR SHARE;
  PERFORM 1 FROM workspaces workspace
  WHERE workspace.account_id = account_id_value
    AND workspace.id = workspace_id_value
  FOR KEY SHARE;
  -- Task rows before membership/session rows (0275 writer order; reentrant
  -- with the preparation pass in the same transaction).
  PERFORM 1 FROM scheduled_tasks task
  WHERE task.account_id = account_id_value
    AND task.workspace_id = workspace_id_value
    AND task.deleted_at IS NULL
    AND task.status = 'active'
    AND (
      (task.created_by_kind = 'subject' AND task.created_by_subject_id = target_subject)
      OR EXISTS (
        SELECT 1 FROM scheduled_task_revision_authorities authority
        WHERE authority.task_id = task.id
          AND authority.task_authority_revision = task.authority_revision
          AND authority.subject_id = target_subject
      )
      OR EXISTS (
        SELECT 1 FROM scheduled_task_personal_resource_authorities authority
        WHERE authority.task_id = task.id
          AND authority.task_authority_revision = task.authority_revision
          AND authority.initiating_human_subject_id = target_subject
      )
      OR EXISTS (
        SELECT 1 FROM scheduled_task_connection_authority_snapshots snapshot
        WHERE snapshot.task_id = task.id
          AND snapshot.task_authority_revision = task.authority_revision
          AND snapshot.owner_subject_id = target_subject
      )
    )
  ORDER BY task.id
  FOR UPDATE;
  -- Serialize the administering roster before re-running the guards: the
  -- actor's organization membership (shared - the organization lifecycle
  -- takes it FOR UPDATE) and every admin/actor/target workspace membership
  -- row in id order. Two concurrent removals of the two last administering
  -- members therefore serialize, and the loser re-reads a roster with only
  -- one administering member left and fails closed.
  PERFORM 1 FROM organization_memberships org_actor
  WHERE org_actor.account_id = account_id_value
    AND org_actor.subject_id = actor_subject
  FOR SHARE;
  PERFORM 1 FROM workspace_memberships roster
  WHERE roster.account_id = account_id_value
    AND roster.workspace_id = workspace_id_value
    AND (
      roster.subject_id IN (actor_subject, target_subject)
      OR roster.permissions ?| ARRAY['workspace:admin', 'members:manage']
    )
  ORDER BY roster.id
  FOR UPDATE;
  PERFORM opengeni_private.assert_workspace_membership_removal_actor(
    account_id_value, workspace_id_value, actor_subject, target_subject
  );
  SELECT membership.id INTO membership_row_id
  FROM workspace_memberships membership
  WHERE membership.account_id = account_id_value
    AND membership.workspace_id = workspace_id_value
    AND membership.subject_id = target_subject;
  IF membership_row_id IS NULL THEN
    DELETE FROM session_visibility_write_capabilities capability
    WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
      AND capability.transaction_id = pg_catalog.pg_current_xact_id()
      AND capability.capability_id = visibility_capability_id;
    PERFORM pg_catalog.set_config(
      'opengeni.session_visibility_write_capability',
      coalesce(previous_visibility_capability, ''), true
    );
    PERFORM pg_catalog.set_config(
      'opengeni.workspace_id', coalesce(previous_workspace, ''), true
    );
    PERFORM pg_catalog.set_config(
      'opengeni.session_activity_gate_state',
      coalesce(previous_activity_gate_state, ''), true
    );
    PERFORM pg_catalog.set_config(
      'opengeni.session_activity_gate_workspace_id',
      coalesce(previous_activity_gate_workspace, ''), true
    );
    PERFORM opengeni_private.close_session_tenancy_fenced_access(removal_fenced_access_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_membership_lifecycle, ''), true
  );
    RETURN pg_catalog.jsonb_build_object('removed', false);
  END IF;
  SELECT membership.id INTO target_membership_id
  FROM organization_memberships membership
  WHERE membership.account_id = account_id_value
    AND membership.subject_id = target_subject;
  PERFORM 1 FROM sessions affected
  WHERE affected.account_id = account_id_value
    AND affected.workspace_id = workspace_id_value
    AND (
      (target_membership_id IS NOT NULL
        AND affected.owner_organization_membership_id = target_membership_id)
      OR EXISTS (
        SELECT 1 FROM session_turns initiated
        WHERE initiated.session_id = affected.id
          AND initiated.initiating_human_subject_id = target_subject
      )
    )
  ORDER BY affected.id
  FOR NO KEY UPDATE;
  PERFORM 1 FROM session_turns turn_row
  WHERE turn_row.account_id = account_id_value
    AND turn_row.workspace_id = workspace_id_value
    AND EXISTS (
      SELECT 1 FROM sessions owned
      WHERE owned.id = turn_row.session_id
        AND (
          (target_membership_id IS NOT NULL
            AND owned.owner_organization_membership_id = target_membership_id)
          OR turn_row.initiating_human_subject_id = target_subject
        )
    )
  ORDER BY turn_row.id
  FOR UPDATE;
  PERFORM 1 FROM session_turn_attempts attempt
  WHERE attempt.account_id = account_id_value
    AND attempt.workspace_id = workspace_id_value
    AND EXISTS (
      SELECT 1 FROM sessions owned
      WHERE owned.id = attempt.session_id
        AND (
          (target_membership_id IS NOT NULL
            AND owned.owner_organization_membership_id = target_membership_id)
          OR EXISTS (
            SELECT 1 FROM session_turns initiated
            WHERE initiated.id = attempt.turn_id
              AND initiated.initiating_human_subject_id = target_subject
          )
        )
    )
  ORDER BY attempt.id
  FOR UPDATE;
  PERFORM 1 FROM session_realtime_modes realtime
  WHERE realtime.account_id = account_id_value
    AND realtime.workspace_id = workspace_id_value
    AND realtime.owner_subject_id = target_subject
    AND realtime.state = 'active'
  ORDER BY realtime.id
  FOR UPDATE;
  SELECT COALESCE(pg_catalog.array_agg(realtime.id ORDER BY realtime.id), ARRAY[]::uuid[])
  INTO affected_realtime_ids
  FROM session_realtime_modes realtime
  WHERE realtime.account_id = account_id_value
    AND realtime.workspace_id = workspace_id_value
    AND realtime.owner_subject_id = target_subject
    AND realtime.state = 'active';
  PERFORM 1 FROM session_realtime_connections connection
  WHERE connection.account_id = account_id_value
    AND connection.workspace_id = workspace_id_value
    AND connection.realtime_id = ANY(affected_realtime_ids)
    AND connection.state IN ('negotiating', 'ready', 'active')
  ORDER BY connection.id
  FOR UPDATE;

  -- Pending tool calls with no live attempt need canonical protocol
  -- settlement first, exactly as the organization lifecycle requires.
  IF EXISTS (
    SELECT 1
    FROM session_turns turn_row
    JOIN sessions owned ON owned.id = turn_row.session_id
    WHERE turn_row.account_id = account_id_value
      AND turn_row.workspace_id = workspace_id_value
      AND turn_row.status IN (
        'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
      )
      AND (
        (target_membership_id IS NOT NULL
          AND owned.owner_organization_membership_id = target_membership_id)
        OR turn_row.initiating_human_subject_id = target_subject
      )
      AND EXISTS (
        SELECT 1 FROM session_pending_tool_calls pending
        WHERE pending.account_id = turn_row.account_id
          AND pending.workspace_id = turn_row.workspace_id
          AND pending.session_id = turn_row.session_id
          AND pending.turn_id = turn_row.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM session_turn_attempts live_attempt
        WHERE live_attempt.account_id = turn_row.account_id
          AND live_attempt.workspace_id = turn_row.workspace_id
          AND live_attempt.session_id = turn_row.session_id
          AND live_attempt.turn_id = turn_row.id
          AND live_attempt.id = turn_row.active_attempt_id
          AND live_attempt.state IN ('claimed', 'running')
      )
  ) THEN
    RAISE EXCEPTION 'pending tool calls require canonical protocol settlement'
      USING ERRCODE = '55000';
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(DISTINCT turn_row.session_id), ARRAY[]::uuid[])
  INTO affected_session_ids
  FROM session_turns turn_row
  JOIN sessions owned
    ON owned.account_id = turn_row.account_id
   AND owned.workspace_id = turn_row.workspace_id
   AND owned.id = turn_row.session_id
  WHERE turn_row.account_id = account_id_value
    AND turn_row.workspace_id = workspace_id_value
    AND turn_row.status IN (
      'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
    )
    AND (
      (target_membership_id IS NOT NULL
        AND owned.owner_organization_membership_id = target_membership_id)
      OR turn_row.initiating_human_subject_id = target_subject
    );
  affected_session_ids := ARRAY(
    SELECT DISTINCT candidate.session_id
    FROM (
      SELECT unnest(affected_session_ids) AS session_id
      UNION ALL
      SELECT realtime.session_id
      FROM session_realtime_modes realtime
      WHERE realtime.id = ANY(affected_realtime_ids)
    ) candidate
    ORDER BY candidate.session_id
  );

  interruption_operation_id := pg_catalog.gen_random_uuid();
  INSERT INTO session_command_receipts (
    id, account_id, workspace_id, actor_type, actor_subject_id,
    action, operation_key, canonical_request_hash, result
  ) VALUES (
    interruption_operation_id, account_id_value, workspace_id_value,
    CASE WHEN actor_subject LIKE 'api_key:%' THEN 'service' ELSE 'human' END, actor_subject, 'workspace.membership.remove',
    'workspace-membership:' || operation_id_value::text,
    input_hash_value,
    pg_catalog.jsonb_build_object(
      'workspaceMembershipOperationId', operation_id_value,
      'workspaceMembershipId', membership_row_id,
      'targetSubjectId', target_subject
    )
  );
  INSERT INTO session_attempt_interruptions (
    account_id, workspace_id, session_id, operation_id, attempt_id,
    kind, control_revision
  )
  SELECT attempt.account_id, attempt.workspace_id, attempt.session_id,
    interruption_operation_id, attempt.id, 'authority_change',
    CASE WHEN target_membership_id IS NOT NULL
      AND owned.owner_organization_membership_id = target_membership_id
      THEN owned.authority_epoch + 1 ELSE owned.authority_epoch END
  FROM session_turn_attempts attempt
  JOIN sessions owned ON owned.id = attempt.session_id
  JOIN session_turns initiated ON initiated.id = attempt.turn_id
  WHERE attempt.account_id = account_id_value
    AND attempt.workspace_id = workspace_id_value
    AND (
      (target_membership_id IS NOT NULL
        AND owned.owner_organization_membership_id = target_membership_id)
      OR initiated.initiating_human_subject_id = target_subject
    )
    AND attempt.state IN ('claimed', 'running')
  ON CONFLICT ON CONSTRAINT session_attempt_interruptions_operation_attempt_uq
  DO NOTHING;

  WITH cancelled AS (
    UPDATE session_turns turn_row
    SET status = 'cancelled', active_attempt_id = NULL,
      cancelled_by = actor_subject, cancel_reason = 'authority_changed',
      finished_at = now_value, updated_at = now_value,
      version = turn_row.version + 1
    WHERE turn_row.account_id = account_id_value
      AND turn_row.workspace_id = workspace_id_value
      AND turn_row.status IN (
        'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
      )
      AND EXISTS (
        SELECT 1 FROM sessions owned
        WHERE owned.account_id = turn_row.account_id
          AND owned.workspace_id = turn_row.workspace_id
          AND owned.id = turn_row.session_id
          AND (
            (target_membership_id IS NOT NULL
              AND owned.owner_organization_membership_id = target_membership_id)
            OR turn_row.initiating_human_subject_id = target_subject
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM session_turn_attempts live_attempt
        WHERE live_attempt.account_id = turn_row.account_id
          AND live_attempt.workspace_id = turn_row.workspace_id
          AND live_attempt.session_id = turn_row.session_id
          AND live_attempt.turn_id = turn_row.id
          AND live_attempt.id = turn_row.active_attempt_id
          AND live_attempt.state IN ('claimed', 'running')
      )
    RETURNING turn_row.id
  )
  SELECT COALESCE(pg_catalog.array_agg(cancelled.id ORDER BY cancelled.id), ARRAY[]::uuid[])
  INTO cancelled_turn_ids
  FROM cancelled;

  FOR cancelled_turn IN
    SELECT turn_row.id, turn_row.session_id, turn_row.execution_generation
    FROM session_turns turn_row
    WHERE turn_row.account_id = account_id_value
      AND turn_row.workspace_id = workspace_id_value
      AND turn_row.id = ANY(cancelled_turn_ids)
    ORDER BY turn_row.session_id, turn_row.id
  LOOP
    -- 2091: the sequence comes from the session's event cursor.
    SELECT cursor.last_sequence,
      CASE WHEN affected.active_turn_id = cancelled_turn.id
        THEN 'current' ELSE NULL END
    INTO cancelled_sequence, cancelled_association
    FROM sessions affected
    JOIN session_event_cursors cursor
      ON cursor.account_id = affected.account_id
     AND cursor.workspace_id = affected.workspace_id
     AND cursor.session_id = affected.id
    WHERE affected.account_id = account_id_value
      AND affected.workspace_id = workspace_id_value
      AND affected.id = cancelled_turn.session_id
    FOR UPDATE OF cursor;
    FOR cancelled_request IN
      UPDATE session_human_input_requests request_row
      SET status = 'cancelled', response = '{"outcome":"cancelled"}'::jsonb,
        responded_by = actor_subject, responded_at = now_value,
        updated_at = now_value
      WHERE request_row.account_id = account_id_value
        AND request_row.workspace_id = workspace_id_value
        AND request_row.session_id = cancelled_turn.session_id
        AND request_row.turn_id = cancelled_turn.id
        AND request_row.status = 'pending'
      RETURNING request_row.id, request_row.creation_attempt_id
    LOOP
      cancelled_sequence := cancelled_sequence + 1;
      INSERT INTO session_events (
        account_id, workspace_id, session_id, sequence, type, payload,
        payload_codec_version, turn_id, turn_generation,
        turn_attempt_id, turn_association, occurred_at
      ) VALUES (
        account_id_value, workspace_id_value, cancelled_turn.session_id,
        cancelled_sequence, 'user.humanInputResponse',
        pg_catalog.jsonb_build_object(
          'requestId', cancelled_request.id,
          'response', pg_catalog.jsonb_build_object('outcome', 'cancelled')
        ), 1, cancelled_turn.id, cancelled_turn.execution_generation,
        cancelled_request.creation_attempt_id, cancelled_association, now_value
      );
    END LOOP;
    SELECT
      pg_catalog.array_agg(
        update_row.id ORDER BY update_row.created_at, update_row.id
      ),
      (pg_catalog.array_agg(
        update_row.delivered_history_item_id
        ORDER BY update_row.created_at, update_row.id
      ))[1]
    INTO settled_update_ids, settled_history_item_id
    FROM session_system_updates update_row
    WHERE update_row.account_id = account_id_value
      AND update_row.workspace_id = workspace_id_value
      AND update_row.session_id = cancelled_turn.session_id
      AND update_row.delivered_turn_id = cancelled_turn.id
      AND update_row.state = 'delivered';
    IF COALESCE(pg_catalog.array_length(settled_update_ids, 1), 0) > 0
      AND NOT EXISTS (
        SELECT 1 FROM session_events prior_settlement
        WHERE prior_settlement.account_id = account_id_value
          AND prior_settlement.workspace_id = workspace_id_value
          AND prior_settlement.session_id = cancelled_turn.session_id
          AND prior_settlement.turn_id = cancelled_turn.id
          AND prior_settlement.type = 'system.update.settled'
      )
    THEN
      cancelled_sequence := cancelled_sequence + 1;
      INSERT INTO session_events (
        account_id, workspace_id, session_id, sequence, type, payload,
        payload_codec_version, turn_id, turn_generation,
        turn_association, occurred_at
      ) VALUES (
        account_id_value, workspace_id_value, cancelled_turn.session_id,
        cancelled_sequence, 'system.update.settled',
        pg_catalog.jsonb_build_object(
          'updateIds', pg_catalog.to_jsonb(settled_update_ids),
          'count', pg_catalog.array_length(settled_update_ids, 1),
          'historyItemId', settled_history_item_id,
          'outcome', 'cancelled'
        ), 1, cancelled_turn.id, cancelled_turn.execution_generation,
        cancelled_association, now_value
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM session_events prior_cancel
      WHERE prior_cancel.account_id = account_id_value
        AND prior_cancel.workspace_id = workspace_id_value
        AND prior_cancel.session_id = cancelled_turn.session_id
        AND prior_cancel.turn_id = cancelled_turn.id
        AND prior_cancel.type = 'turn.cancelled'
    ) THEN
      cancelled_sequence := cancelled_sequence + 1;
      INSERT INTO session_events (
        account_id, workspace_id, session_id, sequence, type, payload,
        payload_codec_version, turn_id, turn_generation,
        turn_association, occurred_at
      ) VALUES (
        account_id_value, workspace_id_value, cancelled_turn.session_id,
        cancelled_sequence, 'turn.cancelled',
        pg_catalog.jsonb_build_object('reason', 'authority_changed'),
        1, cancelled_turn.id, cancelled_turn.execution_generation,
        cancelled_association, now_value
      );
    END IF;
    UPDATE sessions affected
    SET updated_at = now_value
    WHERE affected.account_id = account_id_value
      AND affected.workspace_id = workspace_id_value
      AND affected.id = cancelled_turn.session_id;
  END LOOP;

  UPDATE interaction_interventions intervention
  SET status = 'cancelled', response_actor_subject_id = actor_subject,
    version = intervention.version + 1, settled_at = now_value,
    updated_at = now_value
  WHERE intervention.account_id = account_id_value
    AND intervention.workspace_id = workspace_id_value
    AND intervention.originating_turn_id = ANY(cancelled_turn_ids)
    AND intervention.status = 'open';
  DELETE FROM agent_run_states run_state
  WHERE run_state.account_id = account_id_value
    AND run_state.workspace_id = workspace_id_value
    AND run_state.turn_id = ANY(cancelled_turn_ids);
  UPDATE session_realtime_connections connection
  SET state = 'closed', closed_at = now_value, updated_at = now_value
  WHERE connection.account_id = account_id_value
    AND connection.workspace_id = workspace_id_value
    AND connection.realtime_id = ANY(affected_realtime_ids)
    AND connection.state IN ('negotiating', 'ready', 'active');
  WITH ended AS (
    UPDATE session_realtime_modes realtime
    SET state = 'ended', version = realtime.version + 1,
      ended_at = now_value, end_reason = 'authority_revoked',
      updated_at = now_value
    WHERE realtime.account_id = account_id_value
      AND realtime.workspace_id = workspace_id_value
      AND realtime.id = ANY(affected_realtime_ids)
      AND realtime.state = 'active'
    RETURNING realtime.id, realtime.session_id, realtime.operation_id,
      realtime.version, realtime.connection_epoch
  ), advanced AS (
    UPDATE sessions affected
    SET updated_at = now_value
    FROM ended
    WHERE affected.account_id = account_id_value
      AND affected.workspace_id = workspace_id_value
      AND affected.id = ended.session_id
    RETURNING affected.id AS session_id,
      ended.id AS realtime_id, ended.operation_id,
      ended.version, ended.connection_epoch
  )
  INSERT INTO session_events (
    account_id, workspace_id, session_id, sequence, type, payload, occurred_at
  )
  SELECT account_id_value, workspace_id_value, advanced.session_id,
    cursor.last_sequence + 1, 'session.realtime.ended',
    pg_catalog.jsonb_build_object(
      'realtimeId', advanced.realtime_id,
      'operationId', advanced.operation_id,
      'reason', 'authority_revoked',
      'version', advanced.version,
      'connectionEpoch', advanced.connection_epoch
    ), now_value
  FROM advanced
  JOIN session_event_cursors cursor
    ON cursor.account_id = account_id_value
   AND cursor.workspace_id = workspace_id_value
   AND cursor.session_id = advanced.session_id;
  UPDATE sessions affected
  SET active_turn_id = CASE
        WHEN affected.active_turn_id = ANY(cancelled_turn_ids) THEN NULL
        ELSE affected.active_turn_id
      END,
    status = CASE
      WHEN affected.active_turn_id = ANY(cancelled_turn_ids) THEN
        CASE WHEN EXISTS (
          SELECT 1 FROM session_turns queued
          WHERE queued.account_id = affected.account_id
            AND queued.workspace_id = affected.workspace_id
            AND queued.session_id = affected.id
            AND queued.status = 'queued'
        ) THEN 'queued' ELSE 'idle' END
      ELSE affected.status
    END,
    queue_head_position = COALESCE((
      SELECT min(queued.position)::bigint FROM session_turns queued
      WHERE queued.account_id = affected.account_id
        AND queued.workspace_id = affected.workspace_id
        AND queued.session_id = affected.id
        AND queued.status = 'queued'
    ), 0),
    queue_tail_position = COALESCE((
      SELECT max(queued.position)::bigint FROM session_turns queued
      WHERE queued.account_id = affected.account_id
        AND queued.workspace_id = affected.workspace_id
        AND queued.session_id = affected.id
        AND queued.status = 'queued'
    ), 0),
    queue_version = affected.queue_version + 1,
    updated_at = now_value
  WHERE affected.account_id = account_id_value
    AND affected.workspace_id = workspace_id_value
    AND EXISTS (
      SELECT 1 FROM session_turns cancelled
      WHERE cancelled.account_id = affected.account_id
        AND cancelled.workspace_id = affected.workspace_id
        AND cancelled.session_id = affected.id
        AND cancelled.id = ANY(cancelled_turn_ids)
    );
  UPDATE session_system_updates update_row SET state = 'cancelled'
  WHERE update_row.account_id = account_id_value
    AND update_row.workspace_id = workspace_id_value
    AND update_row.state = 'pending'
    AND target_membership_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM sessions owned
      WHERE owned.id = update_row.session_id
        AND owned.owner_organization_membership_id = target_membership_id
    );
  UPDATE session_system_update_outbox outbox
  SET status = 'failed', last_error = 'workspace_membership_remove',
    updated_at = now_value
  WHERE outbox.account_id = account_id_value
    AND outbox.workspace_id = workspace_id_value
    AND outbox.status = 'pending'
    AND target_membership_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM sessions source_session
      WHERE source_session.id = outbox.source_session_id
        AND source_session.owner_organization_membership_id = target_membership_id
    );
  UPDATE session_goals goal_row
  SET status = 'paused', paused_reason = 'api',
    rationale = 'Workspace membership was removed; explicit reauthorization is required.',
    version = goal_row.version + 1, updated_at = now_value
  WHERE goal_row.account_id = account_id_value
    AND goal_row.workspace_id = workspace_id_value
    AND goal_row.status = 'active'
    AND target_membership_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM sessions owned
      WHERE owned.id = goal_row.session_id
        AND owned.owner_organization_membership_id = target_membership_id
    );
  UPDATE scheduled_tasks task
  SET status = 'paused', personal_connection_delegations = '[]'::jsonb,
    authority_revision = task.authority_revision + 1,
    updated_at = now_value
  WHERE task.account_id = account_id_value
    AND task.workspace_id = workspace_id_value
    AND task.deleted_at IS NULL
    AND task.status = 'active'
    AND (
      (task.created_by_kind = 'subject' AND task.created_by_subject_id = target_subject)
      OR EXISTS (
        SELECT 1 FROM scheduled_task_revision_authorities authority
        WHERE authority.task_id = task.id
          AND authority.task_authority_revision = task.authority_revision
          AND authority.subject_id = target_subject
      )
      OR EXISTS (
        SELECT 1 FROM scheduled_task_personal_resource_authorities authority
        WHERE authority.task_id = task.id
          AND authority.task_authority_revision = task.authority_revision
          AND authority.initiating_human_subject_id = target_subject
      )
      OR EXISTS (
        SELECT 1 FROM scheduled_task_connection_authority_snapshots snapshot
        WHERE snapshot.task_id = task.id
          AND snapshot.task_authority_revision = task.authority_revision
          AND snapshot.owner_subject_id = target_subject
      )
    );
  UPDATE organization_user_resource_grants grant_row
  SET status = 'revoked', revoked_at = now_value,
    generation = grant_row.generation + 1, updated_at = now_value
  WHERE grant_row.account_id = account_id_value
    AND grant_row.workspace_id = workspace_id_value
    AND grant_row.status = 'active'
    AND target_membership_id IS NOT NULL
    AND grant_row.owner_organization_membership_id = target_membership_id;
  UPDATE organization_user_resource_grants grant_row
  SET status = 'revoked', revoked_at = now_value,
    generation = grant_row.generation + 1, updated_at = now_value
  WHERE grant_row.account_id = account_id_value
    AND grant_row.workspace_id = workspace_id_value
    AND grant_row.status = 'active'
    AND target_membership_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM sessions owned
      WHERE owned.id = grant_row.session_id
        AND owned.owner_organization_membership_id = target_membership_id
        AND owned.authority_epoch = grant_row.authority_epoch
    );
  IF target_membership_id IS NOT NULL THEN
    WITH advanced AS (
      UPDATE sessions owned SET
        authority_epoch = owned.authority_epoch + 1,
        initial_personal_connection_delegations = '[]'::jsonb
      WHERE owned.account_id = account_id_value
        AND owned.workspace_id = workspace_id_value
        AND owned.owner_organization_membership_id = target_membership_id
      RETURNING owned.id, owned.workspace_id,
        owned.authority_epoch
    )
    INSERT INTO session_events (
      account_id, workspace_id, session_id, sequence, type, payload, occurred_at
    )
    SELECT account_id_value, advanced.workspace_id, advanced.id,
      cursor.last_sequence + 1, 'session.authority.revoked',
      pg_catalog.jsonb_build_object(
        'operationId', operation_id_value,
        'organizationMembershipId', target_membership_id,
        'previousAuthorityEpoch', advanced.authority_epoch - 1,
        'authorityEpoch', advanced.authority_epoch
      ), now_value
    FROM advanced
    JOIN session_event_cursors cursor
      ON cursor.account_id = account_id_value
     AND cursor.workspace_id = advanced.workspace_id
     AND cursor.session_id = advanced.id;
  END IF;
  INSERT INTO session_workflow_wake_outbox (
    session_id, account_id, workspace_id, temporal_workflow_id,
    reason, control_revision
  )
  SELECT affected.id, affected.account_id, affected.workspace_id,
    COALESCE(affected.temporal_workflow_id, 'session-' || affected.id::text),
    'workspace_membership_remove', 1
  FROM sessions affected
  WHERE affected.account_id = account_id_value
    AND affected.workspace_id = workspace_id_value
    AND affected.id = ANY(affected_session_ids)
  ON CONFLICT (session_id) DO UPDATE SET
    wake_revision = session_workflow_wake_outbox.wake_revision + 1,
    control_revision = session_workflow_wake_outbox.wake_revision + 1,
    temporal_workflow_id = EXCLUDED.temporal_workflow_id,
    reason = EXCLUDED.reason, attempts = 0,
    next_attempt_at = now_value, last_error = NULL,
    updated_at = now_value;

  -- Personal per-workspace rows and the membership itself, then the activity
  -- gate finalization exactly as the organization lifecycle performs it.
  DELETE FROM session_list_snapshots snapshot
  WHERE snapshot.workspace_id = workspace_id_value
    AND snapshot.subject_id = target_subject;
  DELETE FROM session_pins pin
  WHERE pin.workspace_id = workspace_id_value
    AND pin.subject_id = target_subject;
  DELETE FROM new_session_drafts draft
  WHERE draft.workspace_id = workspace_id_value
    AND draft.subject_id = target_subject;
  DELETE FROM workspace_memberships membership
  WHERE membership.id = membership_row_id;

  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_state', 'preparing', true
  );
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard DEFERRED;
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_state', 'finalizing', true
  );
  UPDATE workspace_session_activity_revisions counter
  SET revision = counter.revision + 1
  WHERE counter.workspace_id = workspace_id_value
  RETURNING counter.revision INTO activity_revision_value;
  IF activity_revision_value IS NULL THEN
    RAISE EXCEPTION 'workspace membership session activity counter is unavailable'
      USING ERRCODE = '55000';
  END IF;
  UPDATE sessions affected
  SET activity_revision = activity_revision_value,
    activity_revision_pending_xid = NULL
  WHERE affected.account_id = account_id_value
    AND affected.workspace_id = workspace_id_value
    AND affected.activity_revision_pending_xid
      = pg_catalog.pg_current_xact_id()::text::bigint;
  SET CONSTRAINTS sessions_activity_insert_commit_guard,
    sessions_activity_update_commit_guard IMMEDIATE;

  DELETE FROM session_visibility_write_capabilities capability
  WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
    AND capability.transaction_id = pg_catalog.pg_current_xact_id()
    AND capability.capability_id = visibility_capability_id;
  PERFORM pg_catalog.set_config(
    'opengeni.session_visibility_write_capability',
    coalesce(previous_visibility_capability, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', coalesce(previous_workspace, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_state',
    coalesce(previous_activity_gate_state, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_workspace_id',
    coalesce(previous_activity_gate_workspace, ''), true
  );
  PERFORM opengeni_private.close_session_tenancy_fenced_access(removal_fenced_access_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_membership_lifecycle, ''), true
  );
  RETURN pg_catalog.jsonb_build_object(
    'removed', true,
    'workspaceMembershipId', membership_row_id,
    'cancelledTurnIds', pg_catalog.to_jsonb(cancelled_turn_ids),
    'affectedSessionIds', pg_catalog.to_jsonb(affected_session_ids)
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', coalesce(previous_workspace, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_visibility_write_capability',
    coalesce(previous_visibility_capability, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_state',
    coalesce(previous_activity_gate_state, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_workspace_id',
    coalesce(previous_activity_gate_workspace, ''), true
  );
  PERFORM opengeni_private.close_session_tenancy_fenced_access(removal_fenced_access_id);
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle', coalesce(previous_membership_lifecycle, ''), true
  );
  RAISE;
END
$function$;

CREATE OR REPLACE FUNCTION organization_membership_command_0263(p_command jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$
DECLARE
  self_leave boolean := p_command ->> 'action' = 'leave';
  action_name text := CASE WHEN self_leave THEN 'offboard' ELSE p_command ->> 'action' END;
  account_id_value uuid := nullif(p_command ->> 'organizationId', '')::uuid;
  actor_subject text := p_command ->> 'actorSubjectId';
  operation_id_value uuid := nullif(p_command ->> 'operationId', '')::uuid;
  input_hash_value text;
  service_authorized boolean := false;
  receipt_row organization_membership_operation_receipts%ROWTYPE;
  actor organization_memberships%ROWTYPE;
  target organization_memberships%ROWTYPE;
  invitation organization_membership_invitations%ROWTYPE;
  policy organization_user_retention_policies%ROWTYPE;
  result jsonb;
  now_value timestamptz := pg_catalog.clock_timestamp();
  target_subject text;
  target_email text;
  requested_role text;
  target_id uuid;
  expected_revision bigint;
  workspace_id_value uuid;
  reason_value text;
  retention_days_value integer;
  previous_workspace text := pg_catalog.current_setting('opengeni.workspace_id', true);
  previous_visibility_capability text := pg_catalog.current_setting(
    'opengeni.session_visibility_write_capability', true
  );
  previous_activity_gate_state text := pg_catalog.current_setting(
    'opengeni.session_activity_gate_state', true
  );
  previous_activity_gate_workspace text := pg_catalog.current_setting(
    'opengeni.session_activity_gate_workspace_id', true
  );
  visibility_capability_id uuid;
  interruption_operation_id uuid;
  affected_session_ids uuid[];
  affected_realtime_ids uuid[];
  cancelled_turn_ids uuid[];
  cancelled_turn record;
  cancelled_request record;
  cancelled_sequence bigint;
  cancelled_association text;
  settled_update_ids uuid[];
  settled_history_item_id uuid;
  activity_revision_value bigint;
BEGIN
  IF p_command IS NULL
    OR action_name NOT IN ('invite', 'accept', 'revoke_invitation', 'change_role', 'suspend', 'reactivate', 'offboard', 'retention')
    OR account_id_value IS NULL
    OR operation_id_value IS NULL
    OR actor_subject IS NULL
    OR actor_subject IS DISTINCT FROM opengeni_private.current_subject_id()
    OR account_id_value IS DISTINCT FROM opengeni_private.current_account_id()
  THEN
    RAISE EXCEPTION 'organization membership command authority is invalid'
      USING ERRCODE = '42501';
  END IF;
  service_authorized := opengeni_private.external_membership_service_authority(p_command);
  input_hash_value := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_command::text, 'UTF8')), 'hex'
  );
  -- Lock-order repair: advisory organization fence plus a non-conflicting row lock
  -- (see the header: `FOR UPDATE` here inverted the canonical order).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:' || account_id_value::text, 0
  ));
  PERFORM acquire_organization_session_tenancy_fences(
    account_id_value
  );
  PERFORM 1 FROM managed_accounts account WHERE account.id = account_id_value FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'organization not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM pg_catalog.set_config(
    'opengeni.organization_tenancy_lifecycle',
    'organization_membership_lifecycle', true
  );

  SELECT * INTO receipt_row
  FROM organization_membership_operation_receipts receipt
  WHERE receipt.account_id = account_id_value
    AND receipt.operation_id = operation_id_value
  FOR UPDATE;
  IF FOUND THEN
    IF receipt_row.action IS DISTINCT FROM action_name
      OR receipt_row.input_hash IS DISTINCT FROM input_hash_value
    THEN
      RAISE EXCEPTION 'organization operation id was reused with different input'
        USING ERRCODE = '23505';
    END IF;
    RETURN receipt_row.result;
  END IF;

  IF action_name = 'accept' THEN
    target_id := nullif(p_command ->> 'invitationId', '')::uuid;
    expected_revision := nullif(p_command ->> 'expectedRevision', '')::bigint;
    SELECT * INTO invitation
    FROM organization_membership_invitations candidate
    WHERE candidate.id = target_id AND candidate.account_id = account_id_value
    FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'P0002'; END IF;
    IF invitation.target_subject_id IS DISTINCT FROM actor_subject THEN
      RAISE EXCEPTION 'invitation belongs to another subject' USING ERRCODE = '42501';
    END IF;
    IF invitation.status <> 'pending' OR invitation.expires_at <= now_value THEN
      RAISE EXCEPTION 'invitation is not active' USING ERRCODE = '55000';
    END IF;
    IF invitation.revision IS DISTINCT FROM expected_revision THEN
      RAISE EXCEPTION 'invitation revision is stale' USING ERRCODE = '40001';
    END IF;
    SELECT * INTO target FROM organization_memberships membership
    WHERE membership.account_id = account_id_value
      AND membership.subject_id = actor_subject
    FOR UPDATE;
    IF NOT FOUND THEN
      workspace_id_value := gen_random_uuid();
      PERFORM pg_catalog.set_config('opengeni.workspace_id', workspace_id_value::text, true);
      INSERT INTO workspaces (
        id, account_id, name, slug, external_source, external_id
      ) VALUES (
        workspace_id_value, account_id_value, 'Personal workspace', NULL,
        'opengeni:organization-membership', account_id_value::text || ':' || actor_subject
      ) ON CONFLICT (account_id, external_source, external_id) DO UPDATE
        SET updated_at = workspaces.updated_at
      RETURNING id INTO workspace_id_value;
      INSERT INTO workspace_inference_controls (workspace_id, account_id)
      VALUES (workspace_id_value, account_id_value) ON CONFLICT DO NOTHING;
      INSERT INTO organization_memberships (
        account_id, subject_id, role, status, personal_workspace_id
      ) VALUES (
        account_id_value, actor_subject, invitation.role, 'active', workspace_id_value
      ) RETURNING * INTO target;
    ELSE
      IF target.status = 'active' THEN
        RAISE EXCEPTION 'organization membership is already active' USING ERRCODE = '55000';
      END IF;
      RAISE EXCEPTION 'inactive organization membership requires explicit owner lifecycle action'
        USING ERRCODE = '55000';
    END IF;
    UPDATE organization_membership_invitations SET
      status = 'accepted', revision = revision + 1,
      accepted_membership_id = target.id, updated_at = now_value
    WHERE id = invitation.id RETURNING * INTO invitation;
    result := pg_catalog.jsonb_build_object(
      'invitation', opengeni_private.organization_invitation_row_json(invitation),
      'membership', opengeni_private.organization_membership_row_json(target)
    );
    actor := target;
  ELSE
    -- Existing session-visibility activation serializes workspace -> member ->
    -- session. Offboarding spans every owned workspace, so pre-lock that exact
    -- workspace prefix in UUID order before locking either actor or target
    -- membership. This prevents member/workspace lock inversion while the
    -- later per-workspace pass takes the canonical session/turn/attempt suffix.
    IF action_name IN ('suspend', 'offboard') THEN
      target_id := nullif(p_command ->> 'membershipId', '')::uuid;
      expected_revision := nullif(
        p_command ->> 'expectedAuthorizationRevision', ''
      )::bigint;
      FOR workspace_id_value IN
        SELECT workspace.id
        FROM workspaces workspace
        WHERE workspace.account_id = account_id_value
        ORDER BY workspace.id
      LOOP
        PERFORM pg_catalog.set_config(
          'opengeni.workspace_id', workspace_id_value::text, true
        );
        PERFORM 1 FROM workspace_inference_controls control
        WHERE control.account_id = account_id_value
          AND control.workspace_id = workspace_id_value
        FOR SHARE;
        PERFORM 1 FROM workspaces workspace
        WHERE workspace.account_id = account_id_value
          AND workspace.id = workspace_id_value
        FOR KEY SHARE;
      END LOOP;
      PERFORM 1 FROM organization_memberships membership
      WHERE membership.account_id = account_id_value
        AND membership.id IN (
          target_id,
          (
            SELECT candidate.id FROM organization_memberships candidate
            WHERE candidate.account_id = account_id_value
              AND candidate.subject_id = actor_subject
          )
        )
      ORDER BY membership.id
      FOR UPDATE;
      SELECT * INTO actor FROM organization_memberships membership
      WHERE membership.account_id = account_id_value
        AND membership.subject_id = actor_subject;
    ELSE
      SELECT * INTO actor FROM organization_memberships membership
      WHERE membership.account_id = account_id_value
        AND membership.subject_id = actor_subject
      FOR UPDATE;
    END IF;
    IF NOT service_authorized AND (NOT FOUND OR (actor.status <> 'active'
      AND NOT (self_leave AND actor.status = 'suspended'))) THEN
      RAISE EXCEPTION 'active organization membership required' USING ERRCODE = '42501';
    END IF;

    IF action_name = 'invite' THEN
      IF NOT service_authorized AND actor.role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'organization administration required' USING ERRCODE = '42501';
      END IF;
      target_subject := p_command ->> 'targetSubjectId';
      target_email := lower(btrim(p_command ->> 'targetEmail'));
      requested_role := p_command ->> 'role';
      IF target_subject IS NULL OR target_subject NOT LIKE 'user:%'
        OR requested_role NOT IN ('owner', 'admin', 'member')
        OR (actor.role = 'admin' AND requested_role = 'owner')
        OR nullif(p_command ->> 'expiresAt', '')::timestamptz <= now_value
        OR nullif(p_command ->> 'expiresAt', '')::timestamptz > now_value + interval '30 days'
      THEN
        RAISE EXCEPTION 'invitation input is invalid' USING ERRCODE = '22023';
      END IF;
      IF EXISTS (
        SELECT 1 FROM organization_memberships membership
        WHERE membership.account_id = account_id_value
          AND membership.subject_id = target_subject
          AND membership.status = 'active'
      ) THEN
        RAISE EXCEPTION 'subject is already an active organization member' USING ERRCODE = '55000';
      END IF;
      IF EXISTS (
        SELECT 1 FROM organization_memberships membership
        WHERE membership.account_id = account_id_value
          AND membership.subject_id = target_subject
          AND membership.status IN ('suspended', 'revoked')
      ) THEN
        RAISE EXCEPTION 'inactive organization membership cannot be re-invited'
          USING ERRCODE = '55000';
      END IF;
      IF actor.role = 'admin' AND EXISTS (
        SELECT 1 FROM organization_membership_invitations pending_owner
        WHERE pending_owner.account_id = account_id_value
          AND pending_owner.target_subject_id = target_subject
          AND pending_owner.status = 'pending'
          AND pending_owner.role = 'owner'
          AND pending_owner.expires_at > now_value
      ) THEN
        RAISE EXCEPTION 'administrators may not replace a pending owner invitation'
          USING ERRCODE = '42501';
      END IF;
      UPDATE organization_membership_invitations SET
        status = 'revoked', revision = revision + 1, updated_at = now_value
      WHERE account_id = account_id_value
        AND target_subject_id = target_subject AND status = 'pending';
      INSERT INTO organization_membership_invitations (
        account_id, target_subject_id, target_email, role,
        created_by_membership_id, expires_at
      ) VALUES (
        account_id_value, target_subject, target_email, requested_role,
        actor.id, nullif(p_command ->> 'expiresAt', '')::timestamptz
      ) RETURNING * INTO invitation;
      result := opengeni_private.organization_invitation_row_json(invitation);
      target := NULL;
    ELSIF action_name = 'revoke_invitation' THEN
      IF NOT service_authorized AND actor.role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'organization administration required' USING ERRCODE = '42501';
      END IF;
      target_id := nullif(p_command ->> 'invitationId', '')::uuid;
      expected_revision := nullif(p_command ->> 'expectedRevision', '')::bigint;
      SELECT * INTO invitation
      FROM organization_membership_invitations candidate
      WHERE candidate.id = target_id AND candidate.account_id = account_id_value
      FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'P0002'; END IF;
      IF invitation.revision IS DISTINCT FROM expected_revision THEN
        RAISE EXCEPTION 'invitation revision is stale' USING ERRCODE = '40001';
      END IF;
      IF invitation.status <> 'pending' THEN
        RAISE EXCEPTION 'only a pending invitation can be revoked' USING ERRCODE = '55000';
      END IF;
      IF actor.role = 'admin' AND invitation.role = 'owner' THEN
        RAISE EXCEPTION 'administrators may not revoke owner invitations' USING ERRCODE = '42501';
      END IF;
      UPDATE organization_membership_invitations SET
        status = 'revoked', revision = revision + 1, updated_at = now_value
      WHERE id = invitation.id RETURNING * INTO invitation;
      result := opengeni_private.organization_invitation_row_json(invitation);
      target := NULL;
    ELSIF action_name = 'retention' THEN
      IF actor.role <> 'owner' THEN
        RAISE EXCEPTION 'organization owner required' USING ERRCODE = '42501';
      END IF;
      expected_revision := nullif(p_command ->> 'expectedVersion', '')::bigint;
      requested_role := p_command ->> 'mode';
      retention_days_value := nullif(p_command ->> 'retentionDays', '')::integer;
      IF requested_role NOT IN ('retain', 'delete_after')
        OR (requested_role = 'retain' AND retention_days_value IS NOT NULL)
        OR (requested_role = 'delete_after' AND retention_days_value NOT BETWEEN 30 AND 90)
      THEN
        RAISE EXCEPTION 'retention policy input is invalid' USING ERRCODE = '22023';
      END IF;
      SELECT * INTO policy FROM organization_user_retention_policies candidate
      WHERE candidate.account_id = account_id_value FOR UPDATE;
      IF NOT FOUND THEN
        INSERT INTO organization_user_retention_policies (
          account_id, mode, retention_days, version, updated_by_membership_id
        ) VALUES (account_id_value, 'retain', NULL, 1, actor.id)
        RETURNING * INTO policy;
      END IF;
      IF policy.version IS DISTINCT FROM expected_revision THEN
        RAISE EXCEPTION 'retention policy version is stale' USING ERRCODE = '40001';
      END IF;
      UPDATE organization_user_retention_policies SET
        mode = requested_role, retention_days = retention_days_value,
        version = version + 1, updated_by_membership_id = actor.id,
        updated_at = now_value
      WHERE account_id = account_id_value RETURNING * INTO policy;
      result := pg_catalog.jsonb_build_object(
        'organizationId', policy.account_id, 'mode', policy.mode,
        'retentionDays', policy.retention_days, 'version', policy.version,
        'updatedAt', policy.updated_at
      );
      target := NULL;
    ELSE
      IF NOT self_leave AND NOT service_authorized AND actor.role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'organization administration required' USING ERRCODE = '42501';
      END IF;
      target_id := nullif(p_command ->> 'membershipId', '')::uuid;
      expected_revision := nullif(p_command ->> 'expectedAuthorizationRevision', '')::bigint;
      requested_role := p_command ->> 'role';
      reason_value := nullif(btrim(p_command ->> 'reason'), '');
      IF reason_value IS NOT NULL
        AND octet_length(convert_to(reason_value, 'UTF8')) > 512
      THEN RAISE EXCEPTION 'reason is too large' USING ERRCODE = '22023'; END IF;
      PERFORM 1 FROM organization_memberships membership
      WHERE membership.account_id = account_id_value
        AND membership.id IN (actor.id, target_id)
      ORDER BY membership.id FOR UPDATE;
      SELECT * INTO target FROM organization_memberships membership
      WHERE membership.account_id = account_id_value AND membership.id = target_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'organization member not found' USING ERRCODE = 'P0002'; END IF;
      IF target.authorization_revision IS DISTINCT FROM expected_revision THEN
        RAISE EXCEPTION 'organization membership revision is stale' USING ERRCODE = '40001';
      END IF;
      IF self_leave AND (service_authorized OR actor.id IS DISTINCT FROM target.id OR actor_subject NOT LIKE 'user:%') THEN
        RAISE EXCEPTION 'only the person leaving may use self-offboard' USING ERRCODE = '42501';
      END IF;
      IF NOT self_leave AND actor.role = 'admin' AND target.role <> 'member' THEN
        RAISE EXCEPTION 'administrators may manage members only' USING ERRCODE = '42501';
      END IF;
      IF target.role = 'owner' AND (
        action_name IN ('suspend', 'offboard')
        OR (action_name = 'change_role' AND requested_role <> 'owner')
      ) AND NOT EXISTS (
        SELECT 1 FROM organization_memberships other
        WHERE other.account_id = account_id_value AND other.id <> target.id
          AND other.status = 'active' AND other.role = 'owner'
      ) THEN
        IF NOT (self_leave AND NOT EXISTS (
          SELECT 1 FROM organization_memberships other
          WHERE other.account_id = account_id_value AND other.id <> target.id AND other.status <> 'revoked'
        ) AND EXISTS (
          SELECT 1 FROM account_deletion_requests pending
          WHERE pending.subject_id = actor_subject AND pending.status = 'pending'
            AND pending.plan @> jsonb_build_array(jsonb_build_object('membershipId', target.id, 'kind', 'close'))
        )) THEN
          RAISE EXCEPTION 'cannot remove the last active organization owner' USING ERRCODE = '55000';
        END IF;
        PERFORM 1;
      END IF;
      IF action_name = 'change_role' THEN
        IF target.status <> 'active' OR requested_role NOT IN ('owner', 'admin', 'member')
          OR (actor.role = 'admin' AND requested_role = 'owner')
        THEN RAISE EXCEPTION 'role transition is invalid' USING ERRCODE = '55000'; END IF;
        IF requested_role IS DISTINCT FROM target.role THEN
          UPDATE organization_memberships SET role = requested_role,
            authorization_revision = authorization_revision + 1, updated_at = now_value
          WHERE id = target.id RETURNING * INTO target;
        END IF;
      ELSIF action_name = 'reactivate' THEN
        IF target.status <> 'suspended' THEN
          RAISE EXCEPTION 'only a suspended member can be reactivated' USING ERRCODE = '55000';
        END IF;
        UPDATE organization_memberships SET status = 'active',
          authorization_revision = authorization_revision + 1, updated_at = now_value
        WHERE id = target.id RETURNING * INTO target;
      ELSIF action_name IN ('suspend', 'offboard') THEN
        IF action_name = 'suspend' AND target.status <> 'active' THEN
          RAISE EXCEPTION 'only an active member can be suspended' USING ERRCODE = '55000';
        ELSIF action_name = 'offboard' AND target.status NOT IN ('active', 'suspended') THEN
          RAISE EXCEPTION 'only an active or suspended member can be offboarded'
            USING ERRCODE = '55000';
        END IF;
        SELECT * INTO policy FROM organization_user_retention_policies candidate
        WHERE candidate.account_id = account_id_value;
        UPDATE organization_user_resource_grants SET
          status = 'revoked', generation = generation + 1,
          revoked_at = now_value, updated_at = now_value
        WHERE account_id = account_id_value
          AND owner_organization_membership_id = target.id AND status = 'active';
        UPDATE organization_user_resource_authorities SET
          status = 'retained', generation = generation + 1, updated_at = now_value
        WHERE account_id = account_id_value
          AND organization_membership_id = target.id AND status = 'active'
          AND action_name = 'offboard';
        DELETE FROM workspace_memberships
        WHERE account_id = account_id_value AND subject_id = target.subject_id;
        -- Private-session attempts carry the exact authority epoch. Advance it
        -- under each workspace's FORCE-RLS context without touching updated_at
        -- (the session activity commit gate owns that separate concern).
        visibility_capability_id := pg_catalog.gen_random_uuid();
        INSERT INTO session_visibility_write_capabilities (
          backend_pid, transaction_id, capability_id
        ) VALUES (
          pg_catalog.pg_backend_pid(), pg_catalog.pg_current_xact_id(),
          visibility_capability_id
        );
        PERFORM pg_catalog.set_config(
          'opengeni.session_visibility_write_capability',
          visibility_capability_id::text, true
        );
        FOR workspace_id_value IN
          SELECT workspace.id
          FROM workspaces workspace
          WHERE workspace.account_id = account_id_value
          ORDER BY workspace.id
        LOOP
          PERFORM pg_catalog.set_config(
            'opengeni.workspace_id', workspace_id_value::text, true
          );
          PERFORM pg_catalog.set_config(
            'opengeni.session_activity_gate_state', 'open', true
          );
          PERFORM pg_catalog.set_config(
            'opengeni.session_activity_gate_workspace_id', workspace_id_value::text, true
          );
          PERFORM 1 FROM workspace_inference_controls control
          WHERE control.account_id = account_id_value
            AND control.workspace_id = workspace_id_value
          FOR SHARE;
          PERFORM 1 FROM workspaces workspace
          WHERE workspace.account_id = account_id_value
            AND workspace.id = workspace_id_value
          FOR KEY SHARE;
          PERFORM 1 FROM sessions affected
          WHERE affected.account_id = account_id_value
            AND affected.workspace_id = workspace_id_value
            AND (
              affected.owner_organization_membership_id = target.id
              OR EXISTS (
                SELECT 1 FROM session_turns initiated
                WHERE initiated.session_id = affected.id
                  AND initiated.initiating_human_subject_id = target.subject_id
              )
            )
          ORDER BY affected.id
          FOR NO KEY UPDATE;
          PERFORM 1 FROM session_turns turn_row
          WHERE turn_row.account_id = account_id_value
            AND turn_row.workspace_id = workspace_id_value
            AND EXISTS (
              SELECT 1 FROM sessions owned
              WHERE owned.id = turn_row.session_id
                AND (
                  owned.owner_organization_membership_id = target.id
                  OR turn_row.initiating_human_subject_id = target.subject_id
                )
            )
          ORDER BY turn_row.id
          FOR UPDATE;
          PERFORM 1 FROM session_turn_attempts attempt
          WHERE attempt.account_id = account_id_value
            AND attempt.workspace_id = workspace_id_value
            AND EXISTS (
              SELECT 1 FROM sessions owned
              WHERE owned.id = attempt.session_id
                AND (
                  owned.owner_organization_membership_id = target.id
                  OR EXISTS (
                    SELECT 1 FROM session_turns initiated
                    WHERE initiated.id = attempt.turn_id
                      AND initiated.initiating_human_subject_id = target.subject_id
                  )
                )
            )
          ORDER BY attempt.id
          FOR UPDATE;
          PERFORM 1 FROM session_realtime_modes realtime
          WHERE realtime.account_id = account_id_value
            AND realtime.workspace_id = workspace_id_value
            AND realtime.owner_subject_id = target.subject_id
            AND realtime.state = 'active'
          ORDER BY realtime.id
          FOR UPDATE;
          SELECT COALESCE(pg_catalog.array_agg(realtime.id ORDER BY realtime.id), ARRAY[]::uuid[])
          INTO affected_realtime_ids
          FROM session_realtime_modes realtime
          WHERE realtime.account_id = account_id_value
            AND realtime.workspace_id = workspace_id_value
            AND realtime.owner_subject_id = target.subject_id
            AND realtime.state = 'active';
          PERFORM 1 FROM session_realtime_connections connection
          WHERE connection.account_id = account_id_value
            AND connection.workspace_id = workspace_id_value
            AND connection.realtime_id = ANY(affected_realtime_ids)
            AND connection.state IN ('negotiating', 'ready', 'active')
          ORDER BY connection.id
          FOR UPDATE;
          IF EXISTS (
            SELECT 1
            FROM session_turns turn_row
            JOIN sessions owned ON owned.id = turn_row.session_id
            WHERE turn_row.account_id = account_id_value
              AND turn_row.workspace_id = workspace_id_value
              AND turn_row.status IN (
                'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
              )
              AND (
                owned.owner_organization_membership_id = target.id
                OR turn_row.initiating_human_subject_id = target.subject_id
              )
              AND EXISTS (
                SELECT 1 FROM session_pending_tool_calls pending
                WHERE pending.account_id = turn_row.account_id
                  AND pending.workspace_id = turn_row.workspace_id
                  AND pending.session_id = turn_row.session_id
                  AND pending.turn_id = turn_row.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM session_turn_attempts live_attempt
                WHERE live_attempt.account_id = turn_row.account_id
                  AND live_attempt.workspace_id = turn_row.workspace_id
                  AND live_attempt.session_id = turn_row.session_id
                  AND live_attempt.turn_id = turn_row.id
                  AND live_attempt.id = turn_row.active_attempt_id
                  AND live_attempt.state IN ('claimed', 'running')
              )
          ) THEN
            RAISE EXCEPTION 'pending tool calls require canonical protocol settlement'
              USING ERRCODE = '55000';
          END IF;
          SELECT COALESCE(pg_catalog.array_agg(DISTINCT turn_row.session_id), ARRAY[]::uuid[])
          INTO affected_session_ids
          FROM session_turns turn_row
          JOIN sessions owned
            ON owned.account_id = turn_row.account_id
           AND owned.workspace_id = turn_row.workspace_id
           AND owned.id = turn_row.session_id
          WHERE turn_row.account_id = account_id_value
            AND turn_row.workspace_id = workspace_id_value
            AND turn_row.status IN (
              'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
            )
            AND (
              owned.owner_organization_membership_id = target.id
              OR turn_row.initiating_human_subject_id = target.subject_id
            );
          affected_session_ids := ARRAY(
            SELECT DISTINCT candidate.session_id
            FROM (
              SELECT unnest(affected_session_ids) AS session_id
              UNION ALL
              SELECT realtime.session_id
              FROM session_realtime_modes realtime
              WHERE realtime.id = ANY(affected_realtime_ids)
            ) candidate
            ORDER BY candidate.session_id
          );
          interruption_operation_id := pg_catalog.gen_random_uuid();
          INSERT INTO session_command_receipts (
            id, account_id, workspace_id, actor_type, actor_subject_id,
            action, operation_key, canonical_request_hash, result
          ) VALUES (
            interruption_operation_id, account_id_value, workspace_id_value,
            CASE WHEN service_authorized THEN 'service' ELSE 'human' END, actor_subject, 'organization.membership.' || action_name,
            'organization-membership:' || operation_id_value::text,
            input_hash_value,
            pg_catalog.jsonb_build_object(
              'organizationMembershipOperationId', operation_id_value,
              'organizationMembershipId', target.id
            )
          );
          INSERT INTO session_attempt_interruptions (
            account_id, workspace_id, session_id, operation_id, attempt_id,
            kind, control_revision
          )
          SELECT attempt.account_id, attempt.workspace_id, attempt.session_id,
            interruption_operation_id, attempt.id, 'organization_membership_revoked',
            CASE WHEN owned.owner_organization_membership_id = target.id
              THEN owned.authority_epoch + 1 ELSE owned.authority_epoch END
          FROM session_turn_attempts attempt
          JOIN sessions owned ON owned.id = attempt.session_id
          JOIN session_turns initiated ON initiated.id = attempt.turn_id
          WHERE attempt.account_id = account_id_value
            AND attempt.workspace_id = workspace_id_value
            AND (
              owned.owner_organization_membership_id = target.id
              OR initiated.initiating_human_subject_id = target.subject_id
            )
            AND attempt.state IN ('claimed', 'running')
          ON CONFLICT ON CONSTRAINT session_attempt_interruptions_operation_attempt_uq
          DO NOTHING;
          WITH cancelled AS (
            UPDATE session_turns turn_row
            SET status = 'cancelled', active_attempt_id = NULL,
              cancelled_by = actor_subject, cancel_reason = 'authority_changed',
              finished_at = now_value, updated_at = now_value,
              version = turn_row.version + 1
            WHERE turn_row.account_id = account_id_value
              AND turn_row.workspace_id = workspace_id_value
              AND turn_row.status IN (
                'queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'
              )
              AND EXISTS (
                SELECT 1 FROM sessions owned
                WHERE owned.account_id = turn_row.account_id
                  AND owned.workspace_id = turn_row.workspace_id
                  AND owned.id = turn_row.session_id
                  AND (
                    owned.owner_organization_membership_id = target.id
                    OR turn_row.initiating_human_subject_id = target.subject_id
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM session_turn_attempts live_attempt
                WHERE live_attempt.account_id = turn_row.account_id
                  AND live_attempt.workspace_id = turn_row.workspace_id
                  AND live_attempt.session_id = turn_row.session_id
                  AND live_attempt.turn_id = turn_row.id
                  AND live_attempt.id = turn_row.active_attempt_id
                  AND live_attempt.state IN ('claimed', 'running')
              )
            RETURNING turn_row.id
          )
          SELECT COALESCE(pg_catalog.array_agg(cancelled.id ORDER BY cancelled.id), ARRAY[]::uuid[])
          INTO cancelled_turn_ids
          FROM cancelled;
          FOR cancelled_turn IN
            SELECT turn_row.id, turn_row.session_id, turn_row.execution_generation
            FROM session_turns turn_row
            WHERE turn_row.account_id = account_id_value
              AND turn_row.workspace_id = workspace_id_value
              AND turn_row.id = ANY(cancelled_turn_ids)
            ORDER BY turn_row.session_id, turn_row.id
          LOOP
            -- 2091: the sequence comes from the session's event cursor.
            SELECT cursor.last_sequence,
              CASE WHEN affected.active_turn_id = cancelled_turn.id
                THEN 'current' ELSE NULL END
            INTO cancelled_sequence, cancelled_association
            FROM sessions affected
            JOIN session_event_cursors cursor
              ON cursor.account_id = affected.account_id
             AND cursor.workspace_id = affected.workspace_id
             AND cursor.session_id = affected.id
            WHERE affected.account_id = account_id_value
              AND affected.workspace_id = workspace_id_value
              AND affected.id = cancelled_turn.session_id
            FOR UPDATE OF cursor;
            FOR cancelled_request IN
              UPDATE session_human_input_requests request_row
              SET status = 'cancelled', response = '{"outcome":"cancelled"}'::jsonb,
                responded_by = actor_subject, responded_at = now_value,
                updated_at = now_value
              WHERE request_row.account_id = account_id_value
                AND request_row.workspace_id = workspace_id_value
                AND request_row.session_id = cancelled_turn.session_id
                AND request_row.turn_id = cancelled_turn.id
                AND request_row.status = 'pending'
              RETURNING request_row.id, request_row.creation_attempt_id
            LOOP
              cancelled_sequence := cancelled_sequence + 1;
              INSERT INTO session_events (
                account_id, workspace_id, session_id, sequence, type, payload,
                payload_codec_version, turn_id, turn_generation,
                turn_attempt_id, turn_association, occurred_at
              ) VALUES (
                account_id_value, workspace_id_value, cancelled_turn.session_id,
                cancelled_sequence, 'user.humanInputResponse',
                pg_catalog.jsonb_build_object(
                  'requestId', cancelled_request.id,
                  'response', pg_catalog.jsonb_build_object('outcome', 'cancelled')
                ), 1, cancelled_turn.id, cancelled_turn.execution_generation,
                cancelled_request.creation_attempt_id, cancelled_association, now_value
              );
            END LOOP;
            SELECT
              pg_catalog.array_agg(
                update_row.id ORDER BY update_row.created_at, update_row.id
              ),
              (pg_catalog.array_agg(
                update_row.delivered_history_item_id
                ORDER BY update_row.created_at, update_row.id
              ))[1]
            INTO settled_update_ids, settled_history_item_id
            FROM session_system_updates update_row
            WHERE update_row.account_id = account_id_value
              AND update_row.workspace_id = workspace_id_value
              AND update_row.session_id = cancelled_turn.session_id
              AND update_row.delivered_turn_id = cancelled_turn.id
              AND update_row.state = 'delivered';
            IF COALESCE(pg_catalog.array_length(settled_update_ids, 1), 0) > 0
              AND NOT EXISTS (
                SELECT 1 FROM session_events prior_settlement
                WHERE prior_settlement.account_id = account_id_value
                  AND prior_settlement.workspace_id = workspace_id_value
                  AND prior_settlement.session_id = cancelled_turn.session_id
                  AND prior_settlement.turn_id = cancelled_turn.id
                  AND prior_settlement.type = 'system.update.settled'
              )
            THEN
              cancelled_sequence := cancelled_sequence + 1;
              INSERT INTO session_events (
                account_id, workspace_id, session_id, sequence, type, payload,
                payload_codec_version, turn_id, turn_generation,
                turn_association, occurred_at
              ) VALUES (
                account_id_value, workspace_id_value, cancelled_turn.session_id,
                cancelled_sequence, 'system.update.settled',
                pg_catalog.jsonb_build_object(
                  'updateIds', pg_catalog.to_jsonb(settled_update_ids),
                  'count', pg_catalog.array_length(settled_update_ids, 1),
                  'historyItemId', settled_history_item_id,
                  'outcome', 'cancelled'
                ), 1, cancelled_turn.id, cancelled_turn.execution_generation,
                cancelled_association, now_value
              );
            END IF;
            IF NOT EXISTS (
              SELECT 1 FROM session_events prior_cancel
              WHERE prior_cancel.account_id = account_id_value
                AND prior_cancel.workspace_id = workspace_id_value
                AND prior_cancel.session_id = cancelled_turn.session_id
                AND prior_cancel.turn_id = cancelled_turn.id
                AND prior_cancel.type = 'turn.cancelled'
            ) THEN
              cancelled_sequence := cancelled_sequence + 1;
              INSERT INTO session_events (
                account_id, workspace_id, session_id, sequence, type, payload,
                payload_codec_version, turn_id, turn_generation,
                turn_association, occurred_at
              ) VALUES (
                account_id_value, workspace_id_value, cancelled_turn.session_id,
                cancelled_sequence, 'turn.cancelled',
                pg_catalog.jsonb_build_object('reason', 'authority_changed'),
                1, cancelled_turn.id, cancelled_turn.execution_generation,
                cancelled_association, now_value
              );
            END IF;
            UPDATE sessions affected
            SET updated_at = now_value
            WHERE affected.account_id = account_id_value
              AND affected.workspace_id = workspace_id_value
              AND affected.id = cancelled_turn.session_id;
          END LOOP;
          UPDATE interaction_interventions intervention
          SET status = 'cancelled', response_actor_subject_id = actor_subject,
            version = intervention.version + 1, settled_at = now_value,
            updated_at = now_value
          WHERE intervention.account_id = account_id_value
            AND intervention.workspace_id = workspace_id_value
            AND intervention.originating_turn_id = ANY(cancelled_turn_ids)
            AND intervention.status = 'open';
          DELETE FROM agent_run_states run_state
          WHERE run_state.account_id = account_id_value
            AND run_state.workspace_id = workspace_id_value
            AND run_state.turn_id = ANY(cancelled_turn_ids);
          UPDATE session_realtime_connections connection
          SET state = 'closed', closed_at = now_value, updated_at = now_value
          WHERE connection.account_id = account_id_value
            AND connection.workspace_id = workspace_id_value
            AND connection.realtime_id = ANY(affected_realtime_ids)
            AND connection.state IN ('negotiating', 'ready', 'active');
          WITH ended AS (
            UPDATE session_realtime_modes realtime
            SET state = 'ended', version = realtime.version + 1,
              ended_at = now_value, end_reason = 'authority_revoked',
              updated_at = now_value
            WHERE realtime.account_id = account_id_value
              AND realtime.workspace_id = workspace_id_value
              AND realtime.id = ANY(affected_realtime_ids)
              AND realtime.state = 'active'
            RETURNING realtime.id, realtime.session_id, realtime.operation_id,
              realtime.version, realtime.connection_epoch
          ), advanced AS (
            UPDATE sessions affected
            SET updated_at = now_value
            FROM ended
            WHERE affected.account_id = account_id_value
              AND affected.workspace_id = workspace_id_value
              AND affected.id = ended.session_id
            RETURNING affected.id AS session_id,
              ended.id AS realtime_id, ended.operation_id,
              ended.version, ended.connection_epoch
          )
          INSERT INTO session_events (
            account_id, workspace_id, session_id, sequence, type, payload, occurred_at
          )
          SELECT account_id_value, workspace_id_value, advanced.session_id,
            cursor.last_sequence + 1, 'session.realtime.ended',
            pg_catalog.jsonb_build_object(
              'realtimeId', advanced.realtime_id,
              'operationId', advanced.operation_id,
              'reason', 'authority_revoked',
              'version', advanced.version,
              'connectionEpoch', advanced.connection_epoch
            ), now_value
          FROM advanced
          JOIN session_event_cursors cursor
            ON cursor.account_id = account_id_value
           AND cursor.workspace_id = workspace_id_value
           AND cursor.session_id = advanced.session_id;
          UPDATE sessions affected
          SET active_turn_id = CASE
                WHEN affected.active_turn_id = ANY(cancelled_turn_ids) THEN NULL
                ELSE affected.active_turn_id
              END,
            status = CASE
              WHEN affected.active_turn_id = ANY(cancelled_turn_ids) THEN
                CASE WHEN EXISTS (
                  SELECT 1 FROM session_turns queued
                  WHERE queued.account_id = affected.account_id
                    AND queued.workspace_id = affected.workspace_id
                    AND queued.session_id = affected.id
                    AND queued.status = 'queued'
                ) THEN 'queued' ELSE 'idle' END
              ELSE affected.status
            END,
            queue_head_position = COALESCE((
              SELECT min(queued.position)::bigint FROM session_turns queued
              WHERE queued.account_id = affected.account_id
                AND queued.workspace_id = affected.workspace_id
                AND queued.session_id = affected.id
                AND queued.status = 'queued'
            ), 0),
            queue_tail_position = COALESCE((
              SELECT max(queued.position)::bigint FROM session_turns queued
              WHERE queued.account_id = affected.account_id
                AND queued.workspace_id = affected.workspace_id
                AND queued.session_id = affected.id
                AND queued.status = 'queued'
            ), 0),
            queue_version = affected.queue_version + 1,
            updated_at = now_value
          WHERE affected.account_id = account_id_value
            AND affected.workspace_id = workspace_id_value
            AND EXISTS (
              SELECT 1 FROM session_turns cancelled
              WHERE cancelled.account_id = affected.account_id
                AND cancelled.workspace_id = affected.workspace_id
                AND cancelled.session_id = affected.id
                AND cancelled.id = ANY(cancelled_turn_ids)
            );
          UPDATE session_system_updates update_row SET state = 'cancelled'
          WHERE update_row.account_id = account_id_value
            AND update_row.workspace_id = workspace_id_value
            AND update_row.state = 'pending'
            AND EXISTS (
              SELECT 1 FROM sessions owned
              WHERE owned.id = update_row.session_id
                AND owned.owner_organization_membership_id = target.id
            );
          UPDATE session_system_update_outbox outbox
          SET status = 'failed', last_error = 'organization_membership_' || action_name,
            updated_at = now_value
          WHERE outbox.account_id = account_id_value
            AND outbox.workspace_id = workspace_id_value
            AND outbox.status = 'pending'
            AND EXISTS (
              SELECT 1 FROM sessions source_session
              WHERE source_session.id = outbox.source_session_id
                AND source_session.owner_organization_membership_id = target.id
            );
          UPDATE session_goals goal_row
          SET status = 'paused', paused_reason = 'api',
            rationale = CASE WHEN action_name = 'suspend'
              THEN 'Organization membership was suspended; explicit reauthorization is required.'
              ELSE 'Organization membership was revoked; explicit reauthorization is required.' END,
            version = goal_row.version + 1, updated_at = now_value
          WHERE goal_row.account_id = account_id_value
            AND goal_row.workspace_id = workspace_id_value
            AND goal_row.status = 'active'
            AND EXISTS (
              SELECT 1 FROM sessions owned
              WHERE owned.id = goal_row.session_id
                AND owned.owner_organization_membership_id = target.id
            );
          UPDATE scheduled_tasks task
          SET status = 'paused', personal_connection_delegations = '[]'::jsonb,
            authority_revision = task.authority_revision + 1,
            updated_at = now_value
          WHERE task.account_id = account_id_value
            AND task.workspace_id = workspace_id_value
            AND task.status = 'active'
            AND task.created_by_kind = 'subject'
            AND task.created_by_subject_id = target.subject_id;
          UPDATE organization_user_resource_grants grant_row
          SET status = 'revoked', revoked_at = now_value,
            generation = grant_row.generation + 1, updated_at = now_value
          WHERE grant_row.account_id = account_id_value
            AND grant_row.workspace_id = workspace_id_value
            AND grant_row.status = 'active'
            AND EXISTS (
              SELECT 1 FROM sessions owned
              WHERE owned.id = grant_row.session_id
                AND owned.owner_organization_membership_id = target.id
                AND owned.authority_epoch = grant_row.authority_epoch
            );
          WITH advanced AS (
            UPDATE sessions owned SET
              authority_epoch = owned.authority_epoch + 1,
              initial_personal_connection_delegations = '[]'::jsonb
            WHERE owned.account_id = account_id_value
              AND owned.workspace_id = workspace_id_value
              AND owned.owner_organization_membership_id = target.id
            RETURNING owned.id, owned.workspace_id,
              owned.authority_epoch
          )
          INSERT INTO session_events (
            account_id, workspace_id, session_id, sequence, type, payload, occurred_at
          )
          SELECT account_id_value, advanced.workspace_id, advanced.id,
            cursor.last_sequence + 1,
            CASE WHEN action_name = 'suspend'
              THEN 'session.authority.suspended' ELSE 'session.authority.revoked' END,
            pg_catalog.jsonb_build_object(
              'operationId', operation_id_value,
              'organizationMembershipId', target.id,
              'previousAuthorityEpoch', advanced.authority_epoch - 1,
              'authorityEpoch', advanced.authority_epoch
            ), now_value
          FROM advanced
          JOIN session_event_cursors cursor
            ON cursor.account_id = account_id_value
           AND cursor.workspace_id = advanced.workspace_id
           AND cursor.session_id = advanced.id;
          INSERT INTO session_workflow_wake_outbox (
            session_id, account_id, workspace_id, temporal_workflow_id,
            reason, control_revision
          )
          SELECT affected.id, affected.account_id, affected.workspace_id,
            COALESCE(affected.temporal_workflow_id, 'session-' || affected.id::text),
            'organization_membership_' || action_name, 1
          FROM sessions affected
          WHERE affected.account_id = account_id_value
            AND affected.workspace_id = workspace_id_value
            AND affected.id = ANY(affected_session_ids)
          ON CONFLICT (session_id) DO UPDATE SET
            wake_revision = session_workflow_wake_outbox.wake_revision + 1,
            control_revision = session_workflow_wake_outbox.wake_revision + 1,
            temporal_workflow_id = EXCLUDED.temporal_workflow_id,
            reason = EXCLUDED.reason, attempts = 0,
            next_attempt_at = now_value, last_error = NULL,
            updated_at = now_value;
          PERFORM pg_catalog.set_config(
            'opengeni.session_activity_gate_state', 'preparing', true
          );
          SET CONSTRAINTS ALL IMMEDIATE;
          SET CONSTRAINTS sessions_activity_insert_commit_guard,
            sessions_activity_update_commit_guard DEFERRED;
          PERFORM pg_catalog.set_config(
            'opengeni.session_activity_gate_state', 'finalizing', true
          );
          UPDATE workspace_session_activity_revisions counter
          SET revision = counter.revision + 1
          WHERE counter.workspace_id = workspace_id_value
          RETURNING counter.revision INTO activity_revision_value;
          IF activity_revision_value IS NULL THEN
            RAISE EXCEPTION 'organization membership session activity counter is unavailable'
              USING ERRCODE = '55000';
          END IF;
          UPDATE sessions affected
          SET activity_revision = activity_revision_value,
            activity_revision_pending_xid = NULL
          WHERE affected.account_id = account_id_value
            AND affected.workspace_id = workspace_id_value
            AND affected.activity_revision_pending_xid
              = pg_catalog.pg_current_xact_id()::text::bigint;
          SET CONSTRAINTS sessions_activity_insert_commit_guard,
            sessions_activity_update_commit_guard IMMEDIATE;
          SET CONSTRAINTS sessions_activity_insert_commit_guard,
            sessions_activity_update_commit_guard DEFERRED;
          PERFORM pg_catalog.set_config(
            'opengeni.session_activity_gate_state',
            COALESCE(previous_activity_gate_state, ''), true
          );
          PERFORM pg_catalog.set_config(
            'opengeni.session_activity_gate_workspace_id',
            COALESCE(previous_activity_gate_workspace, ''), true
          );
        END LOOP;
        DELETE FROM session_visibility_write_capabilities capability
        WHERE capability.backend_pid = pg_catalog.pg_backend_pid()
          AND capability.transaction_id = pg_catalog.pg_current_xact_id()
          AND capability.capability_id = visibility_capability_id;
        PERFORM pg_catalog.set_config(
          'opengeni.session_visibility_write_capability',
          coalesce(previous_visibility_capability, ''), true
        );
        UPDATE organization_memberships SET
          status = CASE WHEN action_name = 'suspend' THEN 'suspended' ELSE 'revoked' END,
          authorization_revision = authorization_revision + 1,
          revoked_at = CASE WHEN action_name = 'offboard' THEN now_value ELSE NULL END,
          personal_retention_until = CASE
            WHEN action_name = 'offboard' AND policy.mode = 'delete_after'
              THEN now_value + pg_catalog.make_interval(days => policy.retention_days)
            ELSE NULL
          END,
          updated_at = now_value
        WHERE id = target.id RETURNING * INTO target;
      END IF;
      result := opengeni_private.organization_membership_row_json(target);
    END IF;
  END IF;

  INSERT INTO organization_membership_operation_receipts (
    account_id, operation_id, action, input_hash, result
  ) VALUES (
    account_id_value, operation_id_value, action_name, input_hash_value, result
  );
  INSERT INTO organization_membership_lifecycle_events (
    account_id, operation_id, actor_membership_id, actor_service_subject, target_membership_id, kind,
    prior_authorization_revision, resulting_authorization_revision, reason
  ) VALUES (
    account_id_value, operation_id_value, actor.id, CASE WHEN service_authorized THEN actor_subject ELSE NULL END,
    CASE WHEN target.id IS NULL THEN NULL ELSE target.id END,
    action_name, expected_revision,
    CASE WHEN target.id IS NULL THEN NULL ELSE target.authorization_revision END,
    reason_value
  );
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', coalesce(previous_workspace, ''), true
  );
  RETURN result;
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config(
    'opengeni.workspace_id', coalesce(previous_workspace, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_visibility_write_capability',
    coalesce(previous_visibility_capability, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_state',
    coalesce(previous_activity_gate_state, ''), true
  );
  PERFORM pg_catalog.set_config(
    'opengeni.session_activity_gate_workspace_id',
    coalesce(previous_activity_gate_workspace, ''), true
  );
  RAISE;
END
$function$;

CREATE OR REPLACE FUNCTION advance_session_event_cursors_for_inserted_events()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path FROM CURRENT
AS $function$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

DECLARE
  fenced_access_capability_id uuid;
  inserted_group record;
  current_sequence integer;
BEGIN
  PERFORM pg_catalog.set_config(
    'opengeni.session_variable_set_attachments_v1',
    '1',
    true
  );
  fenced_access_capability_id :=
    opengeni_private.open_session_tenancy_fenced_access(
      session_tenancy_fence_target_schema()
    );
  FOR inserted_group IN
    SELECT
      account_id,
      workspace_id,
      session_id,
      MIN(sequence)::integer AS first_sequence,
      MAX(sequence)::integer AS last_sequence,
      MAX(sequence) FILTER (WHERE "event".type in ('agent.message.completed', 'turn.completed', 'turn.failed', 'session.requiresAction', 'session.humanInput.requested', 'tool.auth_needed', 'credential.auth_needed', 'goal.completed', 'goal.paused', 'goal.progress', 'goal.rewrite.proposed', 'rig.setup.failed', 'sandbox.operation.failed', 'sandbox.box.lost', 'workspace.revision.degraded', 'machine.op.failed', 'machine.link.lost', 'session.event.envelope_omitted')
    and "event".duplicate_of_event_id is null
    and ("event".turn_association is null or "event".turn_association = 'current')
    and ("event".type <> 'agent.message.completed' or coalesce("event".payload ->> 'text', '') <> '')
    and ("event".type <> 'agent.message.completed' or coalesce("event".payload ->> 'phase', '') <> 'commentary')
    -- 1289: an answer that is the no-reply token is nothing for the person.
    and ("event".type <> 'agent.message.completed'
      or not opengeni_private.no_reply_text_v1("event".payload ->> 'text'))
    and ("event".type <> 'turn.completed'
      or not opengeni_private.no_reply_text_v1("event".payload ->> 'output')
      or coalesce("event".payload ->> 'reply', '') <> '')
    and ("event".type <> 'turn.completed' or ("event".payload ->> 'segmentLimit') = 'session_usage_limit' or (
      not ("event".payload ?| array['maintenance', 'segmentLimit'])
      and ((
        coalesce(nullif("event".payload -> 'output', 'null'::jsonb), "event".payload -> 'result') is not null
        and coalesce(nullif("event".payload -> 'output', 'null'::jsonb), "event".payload -> 'result') not in ('null'::jsonb, '""'::jsonb)
      ) or coalesce("event".payload ->> 'reply', '') <> '')
    )))::integer AS last_meaningful_sequence,
      COUNT(*)::integer AS sequence_count,
      COUNT(DISTINCT sequence)::integer AS distinct_sequence_count,
      BOOL_OR(type NOT IN (
        'agent.message.delta',
        'agent.reasoning.delta',
        'sandbox.command.output.delta',
        'terminal.pty.output.delta',
        'sandbox.box.created',
        'sandbox.box.terminated',
        'sandbox.box.snapshot',
        'sandbox.env.drift',
        'session.route.reconciled',
        'workspace.revision.captured',
        'machine.op.recovered',
        'machine.link.restored',
        'machine.runner.restarted'
      )) AS advances_updated_at
    FROM inserted_session_events event
    GROUP BY account_id, workspace_id, session_id
    ORDER BY workspace_id, session_id
  LOOP
    SELECT last_sequence
    INTO current_sequence
    FROM session_event_cursors
    WHERE account_id = inserted_group.account_id
      AND workspace_id = inserted_group.workspace_id
      AND session_id = inserted_group.session_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event cursor is missing for an inserted event';
    END IF;
    IF inserted_group.distinct_sequence_count <> inserted_group.sequence_count
      OR inserted_group.first_sequence <> current_sequence + 1
      OR inserted_group.last_sequence <> current_sequence + inserted_group.sequence_count
    THEN
      RAISE EXCEPTION USING
        ERRCODE = '55000',
        MESSAGE = 'session event insert does not exactly continue the durable cursor',
        DETAIL = pg_catalog.format(
          'workspace_id=%s session_id=%s current=%s first=%s last=%s count=%s distinct=%s',
          inserted_group.workspace_id,
          inserted_group.session_id,
          current_sequence,
          inserted_group.first_sequence,
          inserted_group.last_sequence,
          inserted_group.sequence_count,
          inserted_group.distinct_sequence_count
        );
    END IF;

    UPDATE session_event_cursors
    SET last_sequence = inserted_group.last_sequence,
        last_meaningful_sequence = greatest(last_meaningful_sequence, coalesce(inserted_group.last_meaningful_sequence, 0)),
        revision = revision + 1,
        updated_at = pg_catalog.now(),
        -- 1878: the session's activity. 2091: the cursor alone carries an
        -- event's activity; the sessions row is no longer rewritten for it.
        activity_at = CASE WHEN inserted_group.advances_updated_at
          THEN greatest(coalesce(activity_at, '-infinity'::timestamptz), statement_timestamp())
          ELSE activity_at END,
        activity_xid = CASE WHEN inserted_group.advances_updated_at
          THEN pg_current_xact_id()
          ELSE activity_xid END
    WHERE account_id = inserted_group.account_id
      AND workspace_id = inserted_group.workspace_id
      AND session_id = inserted_group.session_id
      AND last_sequence = current_sequence;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '40001',
        MESSAGE = 'session event cursor changed while applying an inserted event statement';
    END IF;
  END LOOP;
  PERFORM opengeni_private.close_session_tenancy_fenced_access(
    fenced_access_capability_id
  );
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  IF fenced_access_capability_id IS NOT NULL THEN
    PERFORM opengeni_private.close_session_tenancy_fenced_access(
      fenced_access_capability_id
    );
  END IF;
  RAISE;
END;
END
$function$;

DO $pin$
DECLARE
  data_schema constant text := current_schema();
BEGIN
  EXECUTE format(
    'ALTER FUNCTION %I.transition_session_visibility(uuid, uuid, uuid, text, text, integer, text, text, integer) SET search_path = pg_catalog, %I, pg_temp',
    data_schema, data_schema);
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.configure_fork_session_runtime(uuid, uuid, uuid, uuid, text, jsonb, uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp',
    data_schema);
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.discard_refused_session_create_v1(uuid, uuid) SET search_path = pg_catalog, %I, pg_temp',
    data_schema);
  EXECUTE format(
    'ALTER FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) SET search_path = pg_catalog, %I, pg_temp',
    data_schema, data_schema);
  EXECUTE format(
    'ALTER FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, uuid) SET search_path = pg_catalog, %I, pg_temp',
    data_schema, data_schema);
  EXECUTE format(
    'ALTER FUNCTION %I.workspace_membership_removal_command(jsonb) SET search_path = pg_catalog, %I, pg_temp',
    data_schema, data_schema);
  EXECUTE format(
    'ALTER FUNCTION %I.organization_membership_command_0263(jsonb) SET search_path = pg_catalog, %I, pg_temp',
    data_schema, data_schema);
  EXECUTE format(
    'ALTER FUNCTION %I.advance_session_event_cursors_for_inserted_events() SET search_path = pg_catalog, %I, pg_temp',
    data_schema, data_schema);
END
$pin$;

-- 2018's list-hint function, plus a branch for the event cursor: a cursor
-- activity change is a session-scoped hint for that session.
DO $session_list_hint_trigger$
DECLARE
  data_schema constant text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION %1$I.notify_session_list_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = pg_catalog, pg_temp
    AS $body$
    DECLARE
      workspace uuid;
      session uuid;
      subject text;
      all_scopes boolean := false;
      hint text;
      flushed integer;
      batch integer;
    BEGIN
      -- The commit check (trigger session_list_hint_outbox_commit_check): this
      -- transaction queued hints and is committing. A live pump sends them;
      -- with none left, send what is queued, its own hints included, now:
      -- every batch, since this check runs once per transaction however many
      -- hints it queued. A short batch means the outbox is empty but for rows
      -- another transaction is sending.
      IF TG_TABLE_NAME = 'session_list_hint_outbox' THEN
        IF has_table_privilege(%2$L, 'SELECT') THEN
          IF NOT EXISTS (SELECT 1 FROM %1$I.session_list_hint_pumps WHERE alive_until > clock_timestamp())
              AND has_table_privilege(%3$L, 'SELECT') AND has_table_privilege(%3$L, 'UPDATE')
              AND has_table_privilege(%3$L, 'DELETE') THEN
            LOOP
              WITH queued AS (
                DELETE FROM %1$I.session_list_hint_outbox
                WHERE ctid = ANY (ARRAY(
                  SELECT ctid FROM %1$I.session_list_hint_outbox LIMIT 10000 FOR UPDATE SKIP LOCKED))
                RETURNING payload
              )
              SELECT (SELECT count(*) FROM queued)::integer,
                (SELECT count(pg_notify('opengeni_session_lists', distinct_queued.payload))
                  FROM (SELECT DISTINCT payload FROM queued) distinct_queued)::integer
              INTO batch, flushed;
              EXIT WHEN batch < 10000;
            END LOOP;
          END IF;
        END IF;
        RETURN NULL;
      END IF;
      IF TG_TABLE_NAME = 'sessions' THEN
        IF TG_OP = 'DELETE' THEN
          workspace := OLD.workspace_id;
          all_scopes := true;
        ELSE
          workspace := NEW.workspace_id;
          session := NEW.id;
          IF TG_OP = 'UPDATE' THEN
            -- The former audience cannot resolve a revoked row. A workspace-only
            -- reconciliation hint removes it without disclosing the private ID.
            all_scopes := ROW(OLD.visibility, OLD.owner_subject_id, OLD.channel_id,
              OLD.parent_session_id, OLD.root_session_id, OLD.site_access_root_id,
              OLD.scope_subject_id, OLD.created_by_kind, OLD.created_by_subject_id, OLD.site_id)
              IS DISTINCT FROM ROW(NEW.visibility, NEW.owner_subject_id, NEW.channel_id,
              NEW.parent_session_id, NEW.root_session_id, NEW.site_access_root_id,
              NEW.scope_subject_id, NEW.created_by_kind, NEW.created_by_subject_id, NEW.site_id);
          END IF;
        END IF;
      ELSIF TG_TABLE_NAME = 'session_pins' THEN
        IF TG_OP = 'DELETE' THEN
          workspace := OLD.workspace_id; subject := OLD.subject_id; session := OLD.session_id;
        ELSE
          workspace := NEW.workspace_id; subject := NEW.subject_id; session := NEW.session_id;
        END IF;
      ELSIF TG_TABLE_NAME = 'session_event_cursors' THEN
        workspace := NEW.workspace_id; session := NEW.session_id;
      ELSIF TG_TABLE_NAME IN ('session_background_commands', 'sandbox_retained_processes', 'session_turns') THEN
        IF TG_OP = 'DELETE' THEN
          workspace := OLD.workspace_id; session := OLD.session_id;
        ELSE
          workspace := NEW.workspace_id; session := NEW.session_id;
        END IF;
      ELSE
        IF TG_OP = 'DELETE' THEN workspace := OLD.workspace_id;
        ELSE workspace := NEW.workspace_id;
        END IF;
        all_scopes := true;
      END IF;
      IF workspace IS NULL THEN
        RETURN NULL;
      END IF;
      hint := json_build_object(
        'schema', TG_TABLE_SCHEMA, 'workspaceId', workspace,
        'sessionId', CASE WHEN all_scopes THEN NULL ELSE session END,
        'subjectId', subject, 'all', all_scopes OR session IS NULL)::text;
      IF has_table_privilege(%2$L, 'SELECT') THEN
        IF EXISTS (SELECT 1 FROM %1$I.session_list_hint_pumps WHERE alive_until > clock_timestamp()) THEN
          IF has_table_privilege(%3$L, 'INSERT') THEN
            INSERT INTO %1$I.session_list_hint_outbox (payload) VALUES (hint);
            -- The first queued hint arms the commit check; later ones skip it.
            IF current_setting('opengeni.session_list_hint_queued', true) IS DISTINCT FROM 'on' THEN
              PERFORM set_config('opengeni.session_list_hint_queued', 'on', true);
            END IF;
            RETURN NULL;
          END IF;
        -- No live pump: send what an expired one left queued, skipping rows
        -- another transaction is sending.
        ELSIF has_table_privilege(%3$L, 'SELECT') AND has_table_privilege(%3$L, 'UPDATE')
            AND has_table_privilege(%3$L, 'DELETE') THEN
          IF EXISTS (SELECT 1 FROM %1$I.session_list_hint_outbox) THEN
            WITH queued AS (
              DELETE FROM %1$I.session_list_hint_outbox
              WHERE ctid = ANY (ARRAY(
                SELECT ctid FROM %1$I.session_list_hint_outbox LIMIT 10000 FOR UPDATE SKIP LOCKED))
              RETURNING payload
            )
            SELECT count(pg_notify('opengeni_session_lists', distinct_queued.payload))::integer
            INTO flushed
            FROM (SELECT DISTINCT payload FROM queued) distinct_queued;
          END IF;
        END IF;
      END IF;
      PERFORM pg_notify('opengeni_session_lists', hint);
      RETURN NULL;
    END
    $body$
  $definition$,
    data_schema,
    pg_catalog.format('%I.session_list_hint_pumps', data_schema),
    pg_catalog.format('%I.session_list_hint_outbox', data_schema));
END
$session_list_hint_trigger$;

-- Activity hints come from the cursor, which every event append and (through
-- the 1878 mirror trigger) every session activity change updates.
DROP TRIGGER sessions_list_update ON sessions;
CREATE TRIGGER sessions_list_update
AFTER UPDATE OF status, active_turn_id, title, title_source, model, reasoning_effort, channel_id,
  parent_session_id, root_session_id, visibility, owner_subject_id, site_access_root_id,
  admission_block, direct_control_state, direct_pause_revision, subtree_run_override_revision,
  input_wait_until, input_wait_turn_id, input_wait_reason, content_archive_state, metadata
ON sessions
FOR EACH ROW
WHEN (
  OLD.status IS DISTINCT FROM NEW.status
  OR OLD.active_turn_id IS DISTINCT FROM NEW.active_turn_id
  OR OLD.title IS DISTINCT FROM NEW.title
  OR OLD.title_source IS DISTINCT FROM NEW.title_source
  OR OLD.model IS DISTINCT FROM NEW.model
  OR OLD.reasoning_effort IS DISTINCT FROM NEW.reasoning_effort
  OR OLD.channel_id IS DISTINCT FROM NEW.channel_id
  OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id
  OR OLD.root_session_id IS DISTINCT FROM NEW.root_session_id
  OR OLD.visibility IS DISTINCT FROM NEW.visibility
  OR OLD.owner_subject_id IS DISTINCT FROM NEW.owner_subject_id
  OR OLD.site_access_root_id IS DISTINCT FROM NEW.site_access_root_id
  OR OLD.admission_block IS DISTINCT FROM NEW.admission_block
  OR OLD.direct_control_state IS DISTINCT FROM NEW.direct_control_state
  OR OLD.direct_pause_revision IS DISTINCT FROM NEW.direct_pause_revision
  OR OLD.subtree_run_override_revision IS DISTINCT FROM NEW.subtree_run_override_revision
  OR OLD.input_wait_until IS DISTINCT FROM NEW.input_wait_until
  OR OLD.input_wait_turn_id IS DISTINCT FROM NEW.input_wait_turn_id
  OR OLD.input_wait_reason IS DISTINCT FROM NEW.input_wait_reason
  OR OLD.content_archive_state IS DISTINCT FROM NEW.content_archive_state
  OR (OLD.metadata -> 'scheduledTaskId') IS DISTINCT FROM (NEW.metadata -> 'scheduledTaskId')
  OR (OLD.metadata -> '_opengeniSiteOrigin') IS DISTINCT FROM (NEW.metadata -> '_opengeniSiteOrigin')
)
EXECUTE FUNCTION notify_session_list_change();

CREATE TRIGGER session_event_cursors_list_activity_update
AFTER UPDATE OF activity_at ON session_event_cursors
FOR EACH ROW
WHEN (OLD.activity_at IS DISTINCT FROM NEW.activity_at)
EXECUTE FUNCTION notify_session_list_change();

DROP TRIGGER sessions_event_projection_cursor_guard ON sessions;
DROP TRIGGER sessions_prevent_event_projection_regression ON sessions;
DROP FUNCTION assert_session_event_projection_not_ahead() RESTRICT;
DROP FUNCTION prevent_session_event_projection_regression() RESTRICT;

-- Remove just the dropped column from the invoker/barrier projection (as 1286
-- did). Dropping the view with RESTRICT refuses unexpected schema-bound
-- readers. Its column list is the current one minus last_sequence, and its
-- exact effective table grants are restored.
DO $view$
DECLARE
  data_schema text := current_schema();
  view_oid oid;
  view_owner oid;
  view_acl aclitem[];
  view_columns text;
  grant_row record;
  grantee_sql text;
BEGIN
  SELECT c.oid, c.relowner, coalesce(c.relacl, acldefault('r', c.relowner))
    INTO STRICT view_oid, view_owner, view_acl
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = data_schema AND c.relname = 'insights_audience_sessions';
  IF pg_get_userbyid(view_owner) <> current_user THEN
    RAISE EXCEPTION 'Insights view must have the migration owner before contraction'
      USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = view_oid AND attacl IS NOT NULL) THEN
    RAISE EXCEPTION 'Insights view column grants require explicit review before contraction'
      USING ERRCODE = '55000';
  END IF;
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO STRICT view_columns
  FROM pg_attribute
  WHERE attrelid = view_oid AND attnum > 0 AND NOT attisdropped AND attname <> 'last_sequence';
  EXECUTE format('DROP VIEW %I.insights_audience_sessions RESTRICT', data_schema);
  EXECUTE format($create_view$
CREATE VIEW %1$I.insights_audience_sessions WITH (security_invoker='true', security_barrier='true') AS
 SELECT %2$s
   FROM %1$I.sessions
  WHERE %1$I.session_site_actor_visible(site_id, site_access_root_id, root_session_id, site_viewer_principal, site_owner_subject_id);
$create_view$, data_schema, view_columns);
  FOR grant_row IN
    SELECT DISTINCT acl.grantee FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE c.oid = format('%I.insights_audience_sessions', data_schema)::regclass
      AND acl.grantee <> view_owner
  LOOP
    grantee_sql := CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC'
      ELSE quote_ident(pg_get_userbyid(grant_row.grantee)) END;
    EXECUTE format('REVOKE ALL ON TABLE %I.insights_audience_sessions FROM %s', data_schema, grantee_sql);
  END LOOP;
  FOR grant_row IN SELECT * FROM aclexplode(view_acl) WHERE grantee <> view_owner LOOP
    grantee_sql := CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC'
      ELSE quote_ident(pg_get_userbyid(grant_row.grantee)) END;
    EXECUTE format('GRANT %s ON TABLE %I.insights_audience_sessions TO %s%s',
      grant_row.privilege_type, data_schema, grantee_sql,
      CASE WHEN grant_row.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END
$view$;

DO $inventory$
DECLARE
  anchor constant text :=
    'ORDER BY session.workspace_id = p_workspace_id DESC, session.updated_at DESC, session.id';
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.%s', pg_catalog.current_schema(),
    'connected_machine_audience_inventory(uuid, uuid, uuid, text, text, boolean)')::regprocedure);
  IF strpos(definition, '(SELECT cursor.activity_at') > 0 THEN
    RETURN;
  END IF;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION '2091 connected machine audience inventory drift' USING ERRCODE = '55000';
  END IF;
  definition := replace(definition, anchor,
    'ORDER BY session.workspace_id = p_workspace_id DESC, (SELECT cursor.activity_at'
    || ' FROM session_event_cursors cursor WHERE cursor.session_id = session.id'
    || ' AND cursor.workspace_id = session.workspace_id) DESC NULLS LAST, session.id');
  EXECUTE definition;
END
$inventory$;

ALTER TABLE sessions DROP COLUMN last_sequence RESTRICT;
