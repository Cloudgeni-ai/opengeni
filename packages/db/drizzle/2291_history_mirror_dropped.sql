-- deployment-mode: rolling
-- contract-step: 2207 (#9196) moved every reader and writer to item_ordered, except one reader: a secret scrub.
-- One started on the earlier release during the rollout reports this table as failed and is run again.
-- Last of three steps (docs/session-storage-lifecycle.md, "Model history stored
-- once"): the jsonb mirror of item_ordered goes. Its triggers go first, the
-- ones left out for good and the tool call ID's to come back without item.
-- DROP TRIGGER takes the table's strongest lock at once, so nothing later in
-- the file waits for a stronger one. Every statement only changes the catalog:
-- the old copies stay on disk until the table is rewritten.
--
-- opengeni_private.fence_legacy_lossless_content_update() keeps its branch for
-- this table: another data schema on the cluster shares the function and may
-- not have run this yet.
--
-- Rollback: a release from before 2207 needs the column back, filled from
-- item_ordered, and 2290's triggers.
DROP TRIGGER a_sync_ordered_model_history ON session_history_items;
DROP TRIGGER session_history_items_lossless_legacy_update_fence ON session_history_items;
DROP TRIGGER session_history_items_tool_call_id ON session_history_items;
ALTER TABLE session_history_items DROP COLUMN item;
DROP FUNCTION sync_session_history_items_ordered();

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
  RETURN NEW;
END $$;

CREATE TRIGGER session_history_items_tool_call_id
  BEFORE INSERT OR UPDATE OF item_ordered, tool_call_id ON session_history_items
  FOR EACH ROW EXECUTE FUNCTION derive_session_history_item_tool_call_id();
