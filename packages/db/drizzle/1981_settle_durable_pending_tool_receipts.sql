-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: one pass over completed receipts only (tens of rows on a large deployment); each workspace reads just the history of turns that hold such a receipt, through the turn position index, and deletes under row locks without the session append fence
-- Settle completed tool-call receipts whose call and result are already in
-- their turn's history.
--
-- A receipt is kept while its call is in flight and is cleared by the history
-- write that makes its call and result durable. Before 1979 a call whose pair
-- was written by a later history write than the one naming the completed call
-- (a native tool search completes before the agent history holds its pair)
-- kept its receipt until the turn settled. Those receipts are proven here with
-- the runtime's own predicate: the turn's history has an item of the
-- receipt's call type with its call ID and, at a later position, an item of
-- the matching result type with the same call ID. The identity is the first
-- non-empty string of callId, call_id, providerData.callId,
-- providerData.call_id and id, as 1979 derives it. Rows written before 1979
-- have no derived tool_call_id, so this reads the items themselves.
--
-- Only receipts with a recorded result and no interruption are candidates;
-- an unproven receipt is left for its turn's settlement, as before.
--
-- Under FORCE row-level security the migration owner sees a workspace's rows
-- only with that workspace's tenant settings, so this walks the workspaces
-- (no row-level security) and sets them transaction-locally for each, with
-- the protocol settings every current writer declares (the session
-- visibility policy that guards receipts reads sessions, and the rich-output
-- delete guard needs the settlement capability). A session-tenancy mutation
-- needs the workspace's tenancy fence, held shared, as every session writer
-- does; the session append fence is never taken. Every setting is reset
-- before the block ends. Rerunning deletes nothing more.
--
-- Rolling: the previous release clears the same receipts by the same
-- predicate and never needs a proven receipt again. Receipts that a previous
-- release pod leaks between this migration and the rollout stay until their
-- turn settles, exactly as before.
DO $migration$
DECLARE
  workspace_row record;
  settled integer;
  total integer := 0;
  workspaces_settled integer := 0;
BEGIN
  PERFORM pg_catalog.set_config('opengeni.pending_tool_event_output_v1', '1', true);
  PERFORM pg_catalog.set_config('opengeni.session_variable_set_attachments_v1', '1', true);
  PERFORM pg_catalog.set_config('opengeni.shared_personal_choice_v1', '1', true);
  PERFORM pg_catalog.set_config('opengeni.site_session_audience_v1', '1', true);
  FOR workspace_row IN
    SELECT id, account_id FROM workspaces ORDER BY id
  LOOP
    PERFORM pg_catalog.set_config('opengeni.account_id', workspace_row.account_id::text, true);
    PERFORM pg_catalog.set_config('opengeni.workspace_id', workspace_row.id::text, true);
    CONTINUE WHEN NOT EXISTS (
      SELECT 1 FROM session_pending_tool_calls receipt
      WHERE receipt.account_id = workspace_row.account_id
        AND receipt.workspace_id = workspace_row.id
        AND receipt.result_item IS NOT NULL
        AND receipt.interruption_kind IS NULL
        AND receipt.turn_id IS NOT NULL
    );
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('session-tenancy:' || workspace_row.id::text, 0)
    );
    WITH candidate AS MATERIALIZED (
      SELECT receipt.id, receipt.session_id, receipt.turn_id, receipt.call_id, receipt.call_type,
        CASE receipt.call_type
          WHEN 'function_call' THEN 'function_call_result'
          WHEN 'computer_call' THEN 'computer_call_result'
          WHEN 'shell_call' THEN 'shell_call_output'
          WHEN 'apply_patch_call' THEN 'apply_patch_call_output'
          WHEN 'tool_search_call' THEN 'tool_search_output'
        END AS result_type
      FROM session_pending_tool_calls receipt
      WHERE receipt.account_id = workspace_row.account_id
        AND receipt.workspace_id = workspace_row.id
        AND receipt.result_item IS NOT NULL
        AND receipt.interruption_kind IS NULL
        AND receipt.turn_id IS NOT NULL
    ),
    turn_identity AS MATERIALIZED (
      SELECT history.session_id, history.turn_id, history.position,
        history.item ->> 'type' AS type,
        coalesce(
          CASE WHEN jsonb_typeof(history.item -> 'callId') = 'string'
            THEN nullif(history.item ->> 'callId', '') END,
          CASE WHEN jsonb_typeof(history.item -> 'call_id') = 'string'
            THEN nullif(history.item ->> 'call_id', '') END,
          CASE WHEN jsonb_typeof(history.item -> 'providerData') = 'object'
            AND jsonb_typeof(history.item -> 'providerData' -> 'callId') = 'string'
            THEN nullif(history.item -> 'providerData' ->> 'callId', '') END,
          CASE WHEN jsonb_typeof(history.item -> 'providerData') = 'object'
            AND jsonb_typeof(history.item -> 'providerData' -> 'call_id') = 'string'
            THEN nullif(history.item -> 'providerData' ->> 'call_id', '') END,
          CASE WHEN jsonb_typeof(history.item -> 'id') = 'string'
            THEN nullif(history.item ->> 'id', '') END
        ) AS call_id
      FROM session_history_items history
      WHERE history.workspace_id = workspace_row.id
        AND (history.session_id, history.turn_id) IN (
          SELECT DISTINCT candidate.session_id, candidate.turn_id FROM candidate
        )
        AND jsonb_typeof(history.item) = 'object'
        AND jsonb_typeof(history.item -> 'type') = 'string'
        AND history.item ->> 'type' IN (
          'function_call', 'function_call_result',
          'computer_call', 'computer_call_result',
          'shell_call', 'shell_call_output',
          'apply_patch_call', 'apply_patch_call_output',
          'tool_search_call', 'tool_search_output'
        )
    ),
    durable AS (
      SELECT candidate.id FROM candidate
      WHERE candidate.result_type IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM turn_identity call_row
          JOIN turn_identity result_row
            ON result_row.session_id = call_row.session_id
            AND result_row.turn_id = call_row.turn_id
            AND result_row.call_id = call_row.call_id
            AND result_row.type = candidate.result_type
            AND result_row.position > call_row.position
          WHERE call_row.session_id = candidate.session_id
            AND call_row.turn_id = candidate.turn_id
            AND call_row.type = candidate.call_type
            AND call_row.call_id = candidate.call_id
        )
    )
    DELETE FROM session_pending_tool_calls receipt
    USING durable
    WHERE receipt.id = durable.id
      AND receipt.account_id = workspace_row.account_id
      AND receipt.workspace_id = workspace_row.id;
    GET DIAGNOSTICS settled = ROW_COUNT;
    total := total + settled;
    IF settled > 0 THEN workspaces_settled := workspaces_settled + 1; END IF;
  END LOOP;
  PERFORM pg_catalog.set_config('opengeni.account_id', '', true);
  PERFORM pg_catalog.set_config('opengeni.workspace_id', '', true);
  PERFORM pg_catalog.set_config('opengeni.pending_tool_event_output_v1', '', true);
  PERFORM pg_catalog.set_config('opengeni.session_variable_set_attachments_v1', '', true);
  PERFORM pg_catalog.set_config('opengeni.shared_personal_choice_v1', '', true);
  PERFORM pg_catalog.set_config('opengeni.site_session_audience_v1', '', true);
  RAISE NOTICE 'durable pending tool receipts settled: % in % workspaces', total, workspaces_settled;
END
$migration$;
