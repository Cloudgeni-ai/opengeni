-- deployment-mode: rolling
-- contract-step: no stored table is dropped. DROP TABLE names only the fork's own temporary table, inside the routine, as before.
-- A fork held its workspace's locks while it read and wrote the whole history,
-- so nothing else in the workspace could start or change a chat meanwhile. It
-- now copies first and takes the locks afterwards, in one transaction:
--
--   1. Every check, exactly as before and under the same locks. A replay ends
--      here. Otherwise the locks are released by rolling back to the start of
--      the loop.
--   2. The copy, under no lock: the boundary, the rows and what identifies each
--      source row (id, ctid, xmin) are read by one statement, so from one
--      snapshot, and written for a session id chosen in advance.
--   3. The same checks again under the same locks, and then the source rows are
--      compared with what was copied. A row that was changed, added or removed
--      since the snapshot differs, and no longer can once the locks are held.
--   4. The rest of the fork as before. SET CONSTRAINTS ALL IMMEDIATE then
--      checks the copied rows' deferred keys (2280).
--
-- If the source changed, the copy and the locks are rolled back and steps 2 and
-- 3 run again, at most three times in all; then the fork is refused as for a
-- busy chat (55P03). Rows after a selected message are not compared, so a chat
-- that keeps going doesn't disturb a fork at a message. If another request
-- with the same key finished during the copy, the copy is rolled back and that
-- result is returned.
--
-- Signatures, owner and grants stay, so the previous release forks this way too.
SET LOCAL statement_timeout = '1min';

DO $helpers$
BEGIN
  -- STABLE, so every query in it sees the snapshot of the statement that calls
  -- it. The body is the message fork's own validation, moved.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.session_fork_boundary(
  p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid,
  p_source_event_id uuid, OUT segment_start numeric, OUT boundary_position numeric
) LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  selected_event session_events%%ROWTYPE;
  selected_turn_id uuid;
  boundary_matches integer;
  latest_reset_kind text;
  latest_reset_position numeric;
  latest_reset_payload jsonb;
  latest_reset_created_at timestamptz;
  later_reset_exists boolean;
BEGIN
  -- The whole chat.
  IF p_source_event_id IS NULL THEN
    segment_start := '-Infinity'::numeric;
    boundary_position := 'Infinity'::numeric;
    RETURN;
  END IF;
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
          CROSS JOIN LATERAL (SELECT earlier_user.item_ordered::jsonb AS item OFFSET 0) earlier_value
          WHERE earlier_user.account_id = history.account_id
            AND earlier_user.workspace_id = history.workspace_id
            AND earlier_user.session_id = history.session_id
            AND earlier_user.turn_id = selected_turn_id
            AND earlier_value.item ->> 'role' = 'user'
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
    WHERE result_value.item ->> 'type' IN ('function_call_result', 'function_call_output')
      AND coalesce(result_value.item ->> 'callId', result_value.item ->> 'call_id')
        = coalesce(call_value.item ->> 'callId', call_value.item ->> 'call_id')
      AND call_item.account_id = p_account_id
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
        OR (history.position <> trunc(history.position) AND (
          history_value.item ->> 'type' = 'message'
          AND history_value.item ->> 'role' = 'developer'
          AND jsonb_typeof(history_value.item -> 'content') = 'string'
          AND starts_with(history_value.item ->> 'content', E'<opengeni_knowledge_hints>\n')
          AND right(history_value.item ->> 'content', length(E'\n</opengeni_knowledge_hints>')) = E'\n</opengeni_knowledge_hints>'
        ) IS NOT TRUE AND NOT ((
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
END
$function$
$create$, pg_catalog.current_schema());

  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.copy_session_fork_history(
  p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid,
  p_source_event_id uuid, p_destination_session_id uuid,
  OUT segment_start numeric, OUT boundary_position numeric, OUT history_count integer
) LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
DECLARE
  copy_claim uuid;
BEGIN
  PERFORM set_config('opengeni.organization_tenancy_lifecycle',
    'session_visibility_activation', true);
  DROP TABLE IF EXISTS pg_temp.opengeni_session_fork_history_spool;
  CREATE TEMP TABLE opengeni_session_fork_history_spool (
    source_id uuid NOT NULL,
    source_ctid tid NOT NULL,
    source_xmin xid NOT NULL,
    copied boolean NOT NULL,
    position numeric NOT NULL,
    item_ordered json,
    item_codec_version integer,
    active boolean NOT NULL,
    provider_artifact_invalidated_at timestamptz,
    provider_artifact_invalidation_reason text,
    provider_artifact_invalidated_by_attempt_id uuid,
    created_at timestamptz NOT NULL,
    image_note text
  ) ON COMMIT DROP;
  -- One statement, one snapshot. A Knowledge hint isn't copied, but its row is
  -- kept for the comparison with the source.
  WITH boundary AS MATERIALIZED (
    SELECT found.segment_start, found.boundary_position
    FROM opengeni_private.session_fork_boundary(
      p_account_id, p_source_workspace_id, p_source_session_id, p_source_event_id
    ) found
  ), spooled AS (
    INSERT INTO pg_temp.opengeni_session_fork_history_spool (
      source_id, source_ctid, source_xmin, copied, position, item_ordered,
      item_codec_version, active,
      provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
      provider_artifact_invalidated_by_attempt_id, created_at, image_note
    ) SELECT source_item.id, source_item.ctid, source_item.xmin, source_value.copied,
        source_item.position,
        CASE WHEN source_value.copied THEN source_item.item_ordered END,
        source_item.item_codec_version,
        source_item.active OR p_source_event_id IS NOT NULL,
        source_item.provider_artifact_invalidated_at,
        source_item.provider_artifact_invalidation_reason,
        source_item.provider_artifact_invalidated_by_attempt_id,
        source_item.created_at, source_item.image_note
      FROM boundary
      JOIN session_history_items source_item
        ON source_item.position >= boundary.segment_start
        AND source_item.position <= boundary.boundary_position
      CROSS JOIN LATERAL (SELECT (
          parsed.item ->> 'type' = 'message'
          AND parsed.item ->> 'role' = 'developer'
          AND jsonb_typeof(parsed.item -> 'content') = 'string'
          AND starts_with(parsed.item ->> 'content', E'<opengeni_knowledge_hints>\n')
          AND right(parsed.item ->> 'content', length(E'\n</opengeni_knowledge_hints>')) = E'\n</opengeni_knowledge_hints>'
        ) IS NOT TRUE AS copied
        FROM (SELECT source_item.item_ordered::jsonb AS item OFFSET 0) parsed OFFSET 0) source_value
      WHERE source_item.account_id = p_account_id
        AND source_item.workspace_id = p_source_workspace_id
        AND source_item.session_id = p_source_session_id
      ORDER BY source_item.position
    RETURNING copied
  )
  SELECT boundary.segment_start, boundary.boundary_position,
    (SELECT count(*) FROM spooled WHERE spooled.copied)
  INTO segment_start, boundary_position, history_count
  FROM boundary;

  -- The new chat's row comes later in this transaction.
  SET CONSTRAINTS session_history_items_account_id_fkey,
    session_history_items_workspace_id_fkey,
    session_history_items_session_id_fkey DEFERRED;
  copy_claim := opengeni_private.maintenance_claim_open('session_fork_copy');
  INSERT INTO session_history_items (
    account_id, workspace_id, session_id, turn_id,
    position, item_ordered, item_codec_version, active,
    provider_artifact_invalidated_at, provider_artifact_invalidation_reason,
    provider_artifact_invalidated_by_attempt_id, created_at, image_note
  ) SELECT p_account_id, p_source_workspace_id, p_destination_session_id, NULL,
      source_item.position, source_item.item_ordered, source_item.item_codec_version,
      source_item.active, source_item.provider_artifact_invalidated_at,
      source_item.provider_artifact_invalidation_reason,
      source_item.provider_artifact_invalidated_by_attempt_id, source_item.created_at,
      source_item.image_note
    FROM pg_temp.opengeni_session_fork_history_spool source_item
    WHERE source_item.copied
    ORDER BY source_item.position;
  DELETE FROM opengeni_private.maintenance_claim_capabilities claim
  WHERE claim.id = copy_claim;
END
$function$
$create$, pg_catalog.current_schema());

  -- Called with the locks held. No update leaves a row both its ctid and its
  -- xmin, so an equal pair is the same version. Reads no content. EXCEPT hashes or
  -- sorts, so it stays linear without statistics on the new temporary table.
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.session_fork_source_unchanged(
  p_account_id uuid, p_source_workspace_id uuid, p_source_session_id uuid,
  p_segment_start numeric, p_boundary_position numeric
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path TO 'pg_catalog', %1$L, 'pg_temp'
AS $function$
BEGIN
  RETURN NOT EXISTS (
    (SELECT spool.source_id, spool.source_ctid, spool.source_xmin::text
      FROM pg_temp.opengeni_session_fork_history_spool spool
    EXCEPT
    SELECT history.id, history.ctid, history.xmin::text
      FROM session_history_items history
      WHERE history.account_id = p_account_id
        AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id
        AND history.position >= p_segment_start
        AND history.position <= p_boundary_position)
    UNION ALL
    (SELECT history.id, history.ctid, history.xmin::text
      FROM session_history_items history
      WHERE history.account_id = p_account_id
        AND history.workspace_id = p_source_workspace_id
        AND history.session_id = p_source_session_id
        AND history.position >= p_segment_start
        AND history.position <= p_boundary_position
    EXCEPT
    SELECT spool.source_id, spool.source_ctid, spool.source_xmin::text
      FROM pg_temp.opengeni_session_fork_history_spool spool)
  ) AND NOT EXISTS (
    SELECT 1 FROM session_history_items history
    WHERE history.account_id = p_account_id
      AND history.workspace_id = p_source_workspace_id
      AND history.session_id = p_source_session_id
      AND history.active AND history.position < p_segment_start
  );
END
$function$
$create$, pg_catalog.current_schema());
END
$helpers$;

REVOKE ALL ON FUNCTION opengeni_private.session_fork_boundary(uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.copy_session_fork_history(uuid, uuid, uuid, uuid, uuid)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION
  opengeni_private.session_fork_source_unchanged(uuid, uuid, uuid, numeric, numeric) FROM PUBLIC;

-- Both overloads keep their text except for these edits. An edit replaces the
-- text from from_text to the next to_text, both included.
DO $fork_copies_first$
DECLARE
  target regprocedure;
  at_message boolean;
  definition text;
  edit record;
  parts text[];
  edit_start integer;
  edit_length integer;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)'::regprocedure,
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)'::regprocedure
  ] LOOP
    definition := pg_catalog.pg_get_functiondef(target);
    CONTINUE WHEN pg_catalog.strpos(definition, 'copy_session_fork_history') > 0;
    at_message := pg_catalog.strpos(definition, 'p_source_event_id uuid') > 0;
    FOR edit IN
      SELECT * FROM (VALUES
        -- Variables of the validation that moved, and the loop's own.
        (true, 1, $from$  selected_turn_id uuid;$from$, $to$  later_reset_exists boolean;
$to$, ''),
        (NULL, 1, $from$DECLARE
$from$, '', $new$DECLARE
  source_checked boolean := false;
  history_copied boolean := false;
  copy_attempts integer := 0;
  segment_start numeric;
  boundary_position numeric;
$new$),
        -- Copy first, then today's locks and checks.
        (NULL, 1, $from$  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:'$from$, '', $new$  destination_session_id := gen_random_uuid();
  -- The first pass only checks. Each later pass copies the history and then
  -- checks again. Every pass that ends in one of the OGF conditions rolls back
  -- to here, which removes its copy and releases its locks.
  <<copy_before_locks>>
  LOOP BEGIN
  history_copied := false;
  IF source_checked THEN
    copy_attempts := copy_attempts + 1;
    SELECT copied.segment_start, copied.boundary_position, copied.history_count
      INTO segment_start, boundary_position, history_count
    FROM opengeni_private.copy_session_fork_history(
      p_account_id, p_source_workspace_id, p_source_session_id,
      __SOURCE_EVENT__, destination_session_id
    ) copied;
    history_copied := true;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'organization-membership:'$new$),
        -- Another request with this key finished during the copy.
        (NULL, 2, $from$  IF receipt_row.result ->> 'status' = 'applied' THEN
$from$, '', $new$  IF receipt_row.result ->> 'status' = 'applied' THEN
    IF history_copied THEN
      RAISE EXCEPTION 'session fork already applied' USING ERRCODE = 'OGF02';
    END IF;
$new$),
        (true, 1, $from$  -- Active source work is allowed: the held locks stabilize the selected prefix.$from$, '',
          $new$  -- Active source work is allowed: only rows up to the selected message count.$new$),
        -- The validation and the copy that ran under the locks.
        (true, 1, $from$  IF selected_event.type = 'user.message' THEN
$from$, $to$  GET DIAGNOSTICS history_count = ROW_COUNT;$to$, '__CHECK_COPY__'),
        (false, 1, $from$  DROP TABLE IF EXISTS pg_temp.opengeni_session_fork_history_spool;$from$,
          $to$  GET DIAGNOSTICS history_count = ROW_COUNT;$to$, '__CHECK_COPY__'),
        (NULL, 1, '__CHECK_COPY__', '', $new$  IF NOT source_checked THEN
    RAISE EXCEPTION 'session fork source checked' USING ERRCODE = 'OGF01';
  END IF;
  IF NOT opengeni_private.session_fork_source_unchanged(
    p_account_id, p_source_workspace_id, p_source_session_id, segment_start, boundary_position
  ) THEN
    RAISE EXCEPTION 'session fork source changed' USING ERRCODE = 'OGF03';
  END IF;
  EXIT copy_before_locks;
  EXCEPTION
    WHEN SQLSTATE 'OGF01' THEN source_checked := true;
    WHEN SQLSTATE 'OGF02' THEN source_checked := false;
    WHEN SQLSTATE 'OGF03' THEN
      IF copy_attempts >= 3 THEN
        RAISE EXCEPTION 'session fork source kept changing while it was copied'
          USING ERRCODE = '55P03';
      END IF;
  END; END LOOP;$new$),
        (NULL, 1, $from$
  destination_session_id := gen_random_uuid();
  public_destination_visibility$from$, '', $new$
  public_destination_visibility$new$),
        -- The insert of the copied rows, which follows the MCP servers.
        (NULL, 1, $from$  ORDER BY server_row.created_at, server_row.server_id;

$from$, $to$_fork_history_spool source_item
    ORDER BY source_item.position;

$to$, $new$  ORDER BY server_row.created_at, server_row.server_id;

$new$)
      ) AS edits(for_message, occurrences, from_text, to_text, new_text)
      WHERE edits.for_message IS NULL OR edits.for_message = at_message
    LOOP
      parts := pg_catalog.string_to_array(definition, edit.from_text);
      IF pg_catalog.array_length(parts, 1) <> edit.occurrences + 1 THEN
        RAISE EXCEPTION 'Unexpected fork routine %: %', target, edit.from_text;
      END IF;
      IF edit.to_text = '' THEN
        definition := pg_catalog.replace(definition, edit.from_text,
          pg_catalog.replace(edit.new_text, '__SOURCE_EVENT__',
            CASE WHEN at_message THEN 'p_source_event_id' ELSE 'NULL' END));
      ELSE
        edit_start := pg_catalog.strpos(definition, edit.from_text);
        edit_length := pg_catalog.strpos(
          pg_catalog.substr(definition, edit_start), edit.to_text);
        IF edit_length = 0 THEN
          RAISE EXCEPTION 'Unexpected fork routine %: %', target, edit.to_text;
        END IF;
        definition := pg_catalog.overlay(definition, edit.new_text, edit_start,
          edit_length + pg_catalog.length(edit.to_text) - 1);
      END IF;
    END LOOP;
    EXECUTE definition;
  END LOOP;
END
$fork_copies_first$;
