-- deployment-mode: rolling
-- Model history is stored twice: item_ordered (json, the exact bytes the model
-- is sent) and item, a jsonb mirror the a_sync_ordered_model_history trigger
-- keeps equal to item_ordered::jsonb. The mirror holds no information of its
-- own and is about 40% of the table (docs/session-storage-lifecycle.md,
-- "Model history stored once").
--
-- This is the first, expand step: every SQL reader moves to item_ordered, so
-- a later release can stop writing the mirror. Writes are unchanged: the
-- trigger still fills item, so the previous release's raw readers keep
-- working during a rolling deploy and after a rollback.
--
-- * fork_session_content (both overloads that copy history) reads
--   item_ordered::jsonb wherever it read item (same values: the trigger
--   defines item as exactly that cast) and copies only item_ordered; the
--   trigger derives the copy's item as before.
-- * derive_session_history_item_tool_call_id derives from
--   item_ordered::jsonb.
-- * The provider-artifact invalidation CHECK reads item_ordered ->> 'type'.
--   For top-level keys json and jsonb ->> agree, including the last of
--   duplicate keys. It stays NOT VALID under the same name, like the
--   constraint it replaces.
--
-- fence_legacy_lossless_content_update fires only for statements that write
-- item itself, which current writers never do; it is left alone.
SET LOCAL lock_timeout = '5s';

ALTER TABLE session_history_items
  DROP CONSTRAINT session_history_items_provider_artifact_invalidation_shape_chk,
  ADD CONSTRAINT session_history_items_provider_artifact_invalidation_shape_chk CHECK (
    (provider_artifact_invalidated_at IS NULL
      AND provider_artifact_invalidation_reason IS NULL
      AND provider_artifact_invalidated_by_attempt_id IS NULL)
    OR (provider_artifact_invalidated_at IS NOT NULL
      AND provider_artifact_invalidation_reason = 'encrypted_content_rejected'
      AND provider_artifact_invalidated_by_attempt_id IS NOT NULL
      AND (item_ordered ->> 'type') = ANY (ARRAY['reasoning', 'compaction']))
  ) NOT VALID;

DO $history_readers_fork_content$
DECLARE data_schema text := pg_catalog.quote_ident(pg_catalog.current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION {{schema}}.fork_session_content(p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid, p_actor_subject_id text, p_destination_workspace_id uuid, p_destination_visibility text, p_workspace_shared_acknowledged boolean, p_operation_key text, p_canonical_request_hash text, p_activation_version integer, p_source_event_id uuid)
 RETURNS TABLE(operation_id uuid, event_id uuid, event_sequence integer, session_id uuid, workspace_id uuid, visibility text, authority_epoch integer, copied_history_item_count integer, replay boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $$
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
      CROSS JOIN LATERAL (SELECT history.item_ordered::jsonb AS item OFFSET 0) history_value
      WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id AND history.turn_id = selected_turn_id
        AND history_value.item ->> 'role' = 'user'
        AND NOT EXISTS (SELECT 1 FROM session_events summary_event
          WHERE summary_event.account_id = p_account_id
            AND summary_event.workspace_id = p_source_workspace_id
            AND summary_event.session_id = p_source_session_id
            AND summary_event.type = 'session.context.compacted'
            AND summary_event.payload ->> 'summaryPosition' = history.position::text)
        AND NOT EXISTS (SELECT 1 FROM session_history_items earlier_user
          CROSS JOIN LATERAL (SELECT earlier_user.item_ordered::jsonb AS item OFFSET 0) earlier_user_value
          WHERE earlier_user.account_id = history.account_id
            AND earlier_user.workspace_id = history.workspace_id
            AND earlier_user.session_id = history.session_id
            AND earlier_user.turn_id = selected_turn_id
            AND earlier_user_value.item ->> 'role' = 'user'
            AND earlier_user.position < history.position);
  ELSE
    SELECT min(history.position), count(*) INTO boundary_position, boundary_matches
      FROM session_history_items history
      CROSS JOIN LATERAL (SELECT history.item_ordered::jsonb AS item OFFSET 0) history_value
      WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id AND history.turn_id = selected_event.turn_id
        AND history_value.item ->> 'role' = 'assistant'
        AND CASE WHEN jsonb_typeof(history_value.item -> 'content') = 'array' THEN
          (SELECT string_agg(part.value ->> 'text', '' ORDER BY part.ordinality)
           FROM jsonb_array_elements(history_value.item -> 'content') WITH ORDINALITY part(value, ordinality)
           WHERE part.value ->> 'type' IN ('output_text', 'text'))
          ELSE history_value.item ->> 'content' END = selected_event.payload ->> 'text';
  END IF;
  IF coalesce(boundary_matches, 0) = 0
    AND selected_event.type = 'agent.message.completed'
    AND starts_with(selected_event.payload ->> 'messageId', 'wait_for_input:reply:')
  THEN
    -- A wait_for_input reply: its text is the wait call's `reply` argument.
    SELECT result_item.position, 1 INTO boundary_position, boundary_matches
    FROM session_history_items call_item
    CROSS JOIN LATERAL (SELECT call_item.item_ordered::jsonb AS item OFFSET 0) call_value
    JOIN session_history_items result_item
      ON result_item.account_id = call_item.account_id
      AND result_item.workspace_id = call_item.workspace_id
      AND result_item.session_id = call_item.session_id
      AND result_item.position > call_item.position
    CROSS JOIN LATERAL (SELECT result_item.item_ordered::jsonb AS item OFFSET 0) result_value
    WHERE call_item.account_id = p_account_id
      AND call_item.workspace_id = p_source_workspace_id
      AND call_item.session_id = p_source_session_id
      AND call_item.turn_id = selected_event.turn_id
      AND call_value.item ->> 'type' = 'function_call'
      AND (call_value.item ->> 'name' = 'wait_for_input'
        OR right(call_value.item ->> 'name', length('__wait_for_input')) = '__wait_for_input')
      AND coalesce(call_value.item ->> 'callId', call_value.item ->> 'call_id') IS NOT NULL
      -- CASE keeps the cast from running on arguments that are not JSON.
      AND CASE WHEN pg_input_is_valid(call_value.item ->> 'arguments', 'jsonb')
        THEN (call_value.item ->> 'arguments')::jsonb ->> 'reply' END
        = selected_event.payload ->> 'text'
      AND result_value.item ->> 'type' IN ('function_call_result', 'function_call_output')
      AND coalesce(result_value.item ->> 'callId', result_value.item ->> 'call_id')
        = coalesce(call_value.item ->> 'callId', call_value.item ->> 'call_id')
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
    CROSS JOIN LATERAL (SELECT history.item_ordered::jsonb AS item OFFSET 0) history_value
    WHERE history.account_id = p_account_id AND history.workspace_id = p_source_workspace_id
      AND history.session_id = p_source_session_id
      AND history.position >= segment_start
      AND history.position <= boundary_position
      AND ((NOT history.active AND NOT later_reset_exists)
        OR (history.position <> trunc(history.position) AND NOT ((
          history_value.item ->> 'type' = 'message'
          AND history_value.item ->> 'role' = 'developer'
          AND jsonb_typeof(history_value.item -> 'content') = 'string'
          AND ((starts_with(history_value.item ->> 'content', E'<opengeni_skill_catalog>\n') AND right(history_value.item ->> 'content', length(E'\n</opengeni_skill_catalog>')) = E'\n</opengeni_skill_catalog>') OR (starts_with(history_value.item ->> 'content', E'<opengeni_workspace_governance>\n') AND right(history_value.item ->> 'content', length(E'\n</opengeni_workspace_governance>')) = E'\n</opengeni_workspace_governance>'))
          AND TRUE
        ) IS TRUE) AND (
          history_value.item ->> 'type' = 'unknown'
          AND history_value.item #> '{opengeniReasoningConfiguration,version}' = '1'::jsonb
          AND history_value.item #>> '{opengeniReasoningConfiguration,baselineEffort}'
            IN ('low', 'medium', 'high', 'xhigh', 'max')
          AND history_value.item #>> '{opengeniReasoningConfiguration,effort}'
            IN ('low', 'medium', 'high', 'xhigh', 'max')
          AND jsonb_typeof(history_value.item #> '{opengeniReasoningConfiguration,turnId}') = 'string'
          AND history_value.item #>> '{providerData,type}' = 'configuration_update'
          AND history_value.item #>> '{providerData,reasoning,effort}' =
            history_value.item #>> '{opengeniReasoningConfiguration,effort}'
        ) IS NOT TRUE)
        OR (history_value.item ->> 'type' = 'compaction' AND NOT EXISTS (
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
      SELECT history.position, history_value.item ->> 'type' AS item_type,
        (SELECT identity.value #>> '{}' FROM (VALUES
          (1, history_value.item -> 'callId'), (2, history_value.item -> 'call_id'),
          (3, history_value.item #> '{providerData,callId}'),
          (4, history_value.item #> '{providerData,call_id}'), (5, history_value.item -> 'id')
        ) AS identity(priority, value)
        WHERE jsonb_typeof(identity.value) = 'string' AND identity.value #>> '{}' <> ''
        ORDER BY identity.priority LIMIT 1) AS call_id
      FROM session_history_items history
      CROSS JOIN LATERAL (SELECT history.item_ordered::jsonb AS item OFFSET 0) history_value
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
    item_ordered json NOT NULL,
    item_codec_version integer,
    active boolean NOT NULL,
    provider_artifact_invalidated_at timestamptz,
    provider_artifact_invalidation_reason text,
    provider_artifact_invalidated_by_attempt_id uuid,
    created_at timestamptz NOT NULL
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.opengeni_session_fork_history_spool (
    position, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT source_item.position, source_item.item_ordered,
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
  destination_row.last_sequence := 1;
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
    position, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT p_account_id, p_source_workspace_id, destination_session_id, NULL,
      source_item.position, source_item.item_ordered, source_item.item_codec_version,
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
$$;
$definition$, '{{schema}}', data_schema);
END $history_readers_fork_content$;

DO $history_readers_fork_content_v10$
DECLARE data_schema text := pg_catalog.quote_ident(pg_catalog.current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION {{schema}}.fork_session_content(p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid, p_actor_subject_id text, p_destination_workspace_id uuid, p_destination_visibility text, p_workspace_shared_acknowledged boolean, p_operation_key text, p_canonical_request_hash text, p_activation_version integer)
 RETURNS TABLE(operation_id uuid, event_id uuid, event_sequence integer, session_id uuid, workspace_id uuid, visibility text, authority_epoch integer, copied_history_item_count integer, replay boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
AS $$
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
    item_ordered json NOT NULL,
    item_codec_version integer,
    active boolean NOT NULL,
    provider_artifact_invalidated_at timestamptz,
    provider_artifact_invalidation_reason text,
    provider_artifact_invalidated_by_attempt_id uuid,
    created_at timestamptz NOT NULL
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.opengeni_session_fork_history_spool (
    position, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT source_item.position, source_item.item_ordered,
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
  destination_row.last_sequence := 1;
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
    position, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at
  ) SELECT p_account_id, p_source_workspace_id, destination_session_id, NULL,
      source_item.position, source_item.item_ordered, source_item.item_codec_version,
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
$$;
$definition$, '{{schema}}', data_schema);
END $history_readers_fork_content_v10$;

DO $history_readers_tool_call_id$
DECLARE data_schema text := pg_catalog.quote_ident(pg_catalog.current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION {{schema}}.derive_session_history_item_tool_call_id()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  provider jsonb;
  item_value jsonb := NEW.item_ordered::jsonb;
BEGIN
  NEW.tool_call_id := NULL;
  IF jsonb_typeof(item_value) = 'object'
    AND jsonb_typeof(item_value -> 'type') = 'string'
    AND item_value ->> 'type' IN (
      'function_call', 'function_call_result',
      'computer_call', 'computer_call_result',
      'shell_call', 'shell_call_output',
      'apply_patch_call', 'apply_patch_call_output',
      'tool_search_call', 'tool_search_output'
    )
  THEN
    IF jsonb_typeof(item_value -> 'providerData') = 'object' THEN
      provider := item_value -> 'providerData';
    END IF;
    NEW.tool_call_id := coalesce(
      CASE WHEN jsonb_typeof(item_value -> 'callId') = 'string'
        THEN nullif(item_value ->> 'callId', '') END,
      CASE WHEN jsonb_typeof(item_value -> 'call_id') = 'string'
        THEN nullif(item_value ->> 'call_id', '') END,
      CASE WHEN jsonb_typeof(provider -> 'callId') = 'string'
        THEN nullif(provider ->> 'callId', '') END,
      CASE WHEN jsonb_typeof(provider -> 'call_id') = 'string'
        THEN nullif(provider ->> 'call_id', '') END,
      CASE WHEN jsonb_typeof(item_value -> 'id') = 'string'
        THEN nullif(item_value ->> 'id', '') END
    );
  END IF;
  RETURN NEW;
END $$;
$definition$, '{{schema}}', data_schema);
END $history_readers_tool_call_id$;
