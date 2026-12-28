-- deployment-mode: rolling
-- requires-earlier-release: 2207_history_readers_use_ordered_item.sql
-- contract-step: 2207 (#9196) moved every reader to item_ordered, so the previous release never reads item.
-- Model history is stored twice: item_ordered (json, the exact bytes the model
-- is sent) and item, a jsonb mirror of it that nothing reads since 2207
-- (docs/session-storage-lifecycle.md, "Model history stored once").
--
-- Second of three steps: the mirror is no longer stored. A row written from now
-- on has a NULL item; an older row keeps its copy until its history is written
-- again or the column goes in the third step. Can't be rolled back past 2207,
-- and a release from before 2207 can't run beside it (hence line 2).
--
-- * item loses NOT NULL.
-- * session_history_items_tool_call_id runs last of the BEFORE triggers that
--   see item, so it clears the mirror. Clearing it earlier would hide a changed
--   item from the fence that drops the codec version of a writer without a
--   receipt.
-- * a_sync_ordered_model_history no longer fills item on insert. A writer that
--   sets only item still gets item_ordered from it. An update that sets item to
--   NULL clears the mirror and leaves item_ordered and its codec version alone;
--   before, it cleared item_ordered too and failed.
ALTER TABLE session_history_items ALTER COLUMN item DROP NOT NULL;

CREATE OR REPLACE FUNCTION sync_session_history_items_ordered() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.item_ordered IS NULL THEN
      NEW.item_ordered := NEW.item::json;
    END IF;
  ELSIF NEW.item_ordered::text IS DISTINCT FROM OLD.item_ordered::text THEN
    NEW.item := NEW.item_ordered::jsonb;
  ELSIF NEW.item IS NULL THEN
    NEW.item := OLD.item;
  ELSIF NEW.item IS DISTINCT FROM OLD.item THEN
    NEW.item_ordered := NEW.item::json;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION derive_session_history_item_tool_call_id() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  item_value constant jsonb := NEW.item_ordered::jsonb;
  provider jsonb;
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
  NEW.item := NULL;
  RETURN NEW;
END $$;
