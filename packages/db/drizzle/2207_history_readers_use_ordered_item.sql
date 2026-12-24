-- deployment-mode: rolling
-- Model history is stored twice: item_ordered (json, the exact bytes the model
-- is sent) and item, a jsonb mirror the a_sync_ordered_model_history trigger
-- keeps equal to item_ordered::jsonb (docs/session-storage-lifecycle.md,
-- "Model history stored once").
--
-- First of three steps: every reader in the database moves to item_ordered, so
-- a later release can stop writing the mirror. Writes are unchanged, the
-- trigger still fills item, so the previous release's readers keep working
-- during the rollout and after a rollback.
--
-- * Both fork_session_content overloads read item_ordered::jsonb wherever they
--   read item, once per row, and copy item_ordered only; the trigger fills the
--   copy's item as before. Signatures, owner and grants stay.
-- * The tool_call_id trigger derives from item_ordered::jsonb.
-- * The provider-artifact CHECK reads item_ordered ->> 'type'. For a top-level
--   key json and jsonb ->> give the same text, also the last of duplicate keys.
--   It stays NOT VALID under the same name.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $fork_copies_ordered_item$
DECLARE
  target regprocedure;
  definition text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)'::regprocedure,
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)'::regprocedure
  ] LOOP
    definition := pg_catalog.pg_get_functiondef(target);
    CONTINUE WHEN pg_catalog.strpos(definition, 'source_value') > 0;
    definition := pg_catalog.replace(definition,
      'item jsonb NOT NULL, item_ordered json NOT NULL,', 'item_ordered json NOT NULL,');
    definition := pg_catalog.replace(definition,
      'position, item, item_ordered,', 'position, item_ordered,');
    definition := pg_catalog.replace(definition,
      'source_item.item, source_item.item_ordered,', 'source_item.item_ordered,');
    definition := pg_catalog.replace(definition, $old$
    FROM session_history_items source_item
$old$, $new$
    FROM session_history_items source_item
    CROSS JOIN LATERAL (SELECT source_item.item_ordered::jsonb AS item OFFSET 0) source_value
$new$);
    definition := pg_catalog.replace(definition, 'source_item.item ', 'source_value.item ');
    IF pg_catalog.array_length(pg_catalog.string_to_array(definition, 'source_value'), 1) <> 7
      OR definition ~ '\msource_item\.item\M|\mitem jsonb|, item, '
    THEN
      RAISE EXCEPTION 'Unexpected fork history copy in %', target;
    END IF;
    EXECUTE definition;
  END LOOP;
END
$fork_copies_ordered_item$;

DO $fork_boundary_reads_ordered_item$
DECLARE
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(
    'fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)'::regprocedure);
  IF pg_catalog.strpos(definition, 'history_value') > 0 THEN
    RETURN;
  END IF;
  definition := pg_catalog.replace(definition, $old$
      FROM session_history_items history
$old$, $new$
      FROM session_history_items history
      CROSS JOIN LATERAL (SELECT history.item_ordered::jsonb AS item OFFSET 0) history_value
$new$);
  definition := pg_catalog.replace(definition, $old$
    OR EXISTS (SELECT 1 FROM session_history_items history
    WHERE$old$, $new$
    OR EXISTS (SELECT 1 FROM session_history_items history
    CROSS JOIN LATERAL (SELECT history.item_ordered::jsonb AS item OFFSET 0) history_value
    WHERE$new$);
  definition := pg_catalog.replace(definition, 'history.item ', 'history_value.item ');
  definition := pg_catalog.replace(definition, $old$
        AND NOT EXISTS (SELECT 1 FROM session_history_items earlier_user
$old$, $new$
        AND NOT EXISTS (SELECT 1 FROM session_history_items earlier_user
          CROSS JOIN LATERAL (SELECT earlier_user.item_ordered::jsonb AS item OFFSET 0) earlier_value
$new$);
  definition := pg_catalog.replace(definition, 'earlier_user.item ', 'earlier_value.item ');
  definition := pg_catalog.replace(definition, $old$
    FROM session_history_items call_item
    JOIN session_history_items result_item
$old$, $new$
    FROM session_history_items call_item
    CROSS JOIN LATERAL (SELECT call_item.item_ordered::jsonb AS item OFFSET 0) call_value
    JOIN session_history_items result_item
$new$);
  definition := pg_catalog.replace(definition, $old$
      AND result_item.position > call_item.position
      AND result_item.item ->> 'type' IN ('function_call_result', 'function_call_output')
      AND coalesce(result_item.item ->> 'callId', result_item.item ->> 'call_id')
        = coalesce(call_item.item ->> 'callId', call_item.item ->> 'call_id')
    WHERE $old$, $new$
      AND result_item.position > call_item.position
    CROSS JOIN LATERAL (SELECT result_item.item_ordered::jsonb AS item OFFSET 0) result_value
    WHERE result_value.item ->> 'type' IN ('function_call_result', 'function_call_output')
      AND coalesce(result_value.item ->> 'callId', result_value.item ->> 'call_id')
        = coalesce(call_value.item ->> 'callId', call_value.item ->> 'call_id')
      AND $new$);
  definition := pg_catalog.replace(definition, 'call_item.item ', 'call_value.item ');
  IF pg_catalog.array_length(pg_catalog.string_to_array(
      definition, 'item_ordered::jsonb AS item OFFSET 0'), 1) <> 9
    OR definition ~ '\m(history|earlier_user|call_item|result_item|source_item)\.item\M'
  THEN
    RAISE EXCEPTION 'Unexpected history reads in fork_session_content at a message';
  END IF;
  EXECUTE definition;
END
$fork_boundary_reads_ordered_item$;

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
