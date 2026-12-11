-- deployment-mode: rolling
-- online-safety-exception: explicit-lock: ADD COLUMN takes ACCESS EXCLUSIVE anyway and, without a default, only changes the catalog; taking it first means CREATE TRIGGER never upgrades a weaker lock while writers queue
-- The call ID of a tool call or result history row, as a plain column:
--
-- * session_history_items.tool_call_id: for a row whose item type is a tool
--   call or its result (the pairs of TOOL_RESULT_TYPE_BY_CALL_TYPE), the first
--   non-empty string of callId, call_id, providerData.callId,
--   providerData.call_id and id, which is historyCallId's precedence over the
--   stored JSONB; else NULL. A versioned row stores the codec's encoding of a
--   string only for NUL, lone surrogates or the codec's prefix, so a lookup
--   asks for both forms and decodes the matches before trusting them.
-- * A BEFORE trigger derives it on every insert and on every update of the
--   columns it reads or of itself, so no writer sets it and it can never
--   disagree with the item. It sorts after a_sync_ordered_model_history,
--   which fills item from item_ordered first.
--
-- Why: retiring a completed tool call's receipt proves that its call and
-- result are both in the turn's history, under the session's append fence.
-- Without this column the proof read the turn newest-first until it found
-- them, and a call whose items were not written yet read the entire turn
-- every time: a long turn held the fence, and every event append of the
-- session waited, for tens of seconds. Under row-level security an index on
-- an expression over item is never used for the application role (`->>` is
-- not leakproof), so the proof needs a column; text equality is leakproof.
-- 1980 indexes it.
--
-- Rows written before this migration stay NULL: receipts are kept only for
-- calls in flight, and 1981 settles the completed ones whose items were
-- already written, so no proof needs an older row.
--
-- This file only changes the catalog: ADD COLUMN without a default rewrites
-- nothing. Rolling: the previous release neither names nor reads the column,
-- and its inserts are filled by the trigger. The trigger function is
-- SECURITY INVOKER, so readiness checks of the previous release accept it.
LOCK TABLE session_history_items IN ACCESS EXCLUSIVE MODE;

ALTER TABLE session_history_items ADD COLUMN IF NOT EXISTS tool_call_id text;
COMMENT ON COLUMN session_history_items.tool_call_id IS 'The call ID of a tool call or result row (callId, call_id, providerData.callId, providerData.call_id, then id); derived by trigger, never written directly.';

CREATE FUNCTION derive_session_history_item_tool_call_id() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  provider jsonb;
BEGIN
  NEW.tool_call_id := NULL;
  IF jsonb_typeof(NEW.item) = 'object'
    AND jsonb_typeof(NEW.item -> 'type') = 'string'
    AND NEW.item ->> 'type' IN (
      'function_call', 'function_call_result',
      'computer_call', 'computer_call_result',
      'shell_call', 'shell_call_output',
      'apply_patch_call', 'apply_patch_call_output',
      'tool_search_call', 'tool_search_output'
    )
  THEN
    IF jsonb_typeof(NEW.item -> 'providerData') = 'object' THEN
      provider := NEW.item -> 'providerData';
    END IF;
    NEW.tool_call_id := coalesce(
      CASE WHEN jsonb_typeof(NEW.item -> 'callId') = 'string'
        THEN nullif(NEW.item ->> 'callId', '') END,
      CASE WHEN jsonb_typeof(NEW.item -> 'call_id') = 'string'
        THEN nullif(NEW.item ->> 'call_id', '') END,
      CASE WHEN jsonb_typeof(provider -> 'callId') = 'string'
        THEN nullif(provider ->> 'callId', '') END,
      CASE WHEN jsonb_typeof(provider -> 'call_id') = 'string'
        THEN nullif(provider ->> 'call_id', '') END,
      CASE WHEN jsonb_typeof(NEW.item -> 'id') = 'string'
        THEN nullif(NEW.item ->> 'id', '') END
    );
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION derive_session_history_item_tool_call_id() FROM PUBLIC;
CREATE TRIGGER session_history_items_tool_call_id
  BEFORE INSERT OR UPDATE OF item, item_ordered, tool_call_id ON session_history_items
  FOR EACH ROW EXECUTE FUNCTION derive_session_history_item_tool_call_id();
