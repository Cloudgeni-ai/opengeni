-- deployment-mode: rolling
-- contract-step: Provider checks are strict supersets. Enable the new provider only after the whole fleet has upgraded.
-- No legacy connections or authority to translate: as for a native core
-- provider, -infinity keeps the provider out of the compatibility copier.
INSERT INTO opengeni_private.subscription_core_providers
  (provider, extra_credits, primary_setting_column, connection_kind)
VALUES ('cursor', false, NULL, 'subscription');
INSERT INTO opengeni_private.subscription_provider_cutover_receipts
  (provider, migration, committed_at, seed_rotation)
VALUES ('cursor', '2323_cursor_subscription.sql', '-infinity', '{"mode":"spread"}');

-- Enforce personal ownership even for a caller of a generic shared writer.
ALTER TABLE subscription_connections
  DROP CONSTRAINT subscription_connections_provider_chk,
  ADD CONSTRAINT subscription_connections_provider_chk CHECK (
    provider IN ('codex', 'claude', 'xai') OR
    (provider IN ('antigravity', 'cursor') AND ownership = 'personal' AND kind = 'subscription'
      AND NOT extra_credits_enabled)
  ) NOT VALID;
ALTER TABLE subscription_session_bindings
  DROP CONSTRAINT subscription_session_bindings_check,
  ADD CONSTRAINT subscription_session_bindings_check CHECK (
    provider IN ('codex', 'claude', 'xai', 'antigravity', 'cursor')
    AND choice IN ('automatic', 'explicit') AND version > 0
  ) NOT VALID;
ALTER TABLE subscription_leases
  DROP CONSTRAINT subscription_leases_check,
  ADD CONSTRAINT subscription_leases_check CHECK (
    provider IN ('codex', 'claude', 'xai', 'antigravity', 'cursor')
    AND length(btrim(holder_id)) BETWEEN 1 AND 256 AND generation > 0
  ) NOT VALID;
ALTER TABLE subscription_operation_leases
  DROP CONSTRAINT subscription_operation_leases_provider_check,
  ADD CONSTRAINT subscription_operation_leases_provider_check CHECK (
    provider IN ('codex', 'claude', 'xai', 'antigravity', 'cursor')
  ) NOT VALID;
ALTER TABLE subscription_turn_failures
  DROP CONSTRAINT subscription_turn_failures_check,
  ADD CONSTRAINT subscription_turn_failures_check CHECK (
    provider IN ('codex', 'claude', 'xai', 'antigravity', 'cursor')
    AND length(btrim(failure_kind)) BETWEEN 1 AND 128
  ) NOT VALID;
ALTER TABLE subscription_capacity_waiters
  DROP CONSTRAINT subscription_capacity_waiters_check,
  ADD CONSTRAINT subscription_capacity_waiters_check CHECK (
    provider IN ('codex', 'claude', 'xai', 'antigravity', 'cursor', 'api_key')
    AND length(btrim(wait_reason)) BETWEEN 1 AND 128
  ) NOT VALID;

-- Preserve all existing capability shapes. Only personal_access and
-- binding_access have the closed provider list (1103).
DO $capabilities$
DECLARE
  check_sql text;
  providers text := $$ARRAY['codex'::text, 'claude'::text, 'xai'::text, 'antigravity'::text]$$;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT check_sql FROM pg_constraint
    WHERE conrelid = 'opengeni_private.subscription_runtime_capabilities'::regclass
    AND conname = 'subscription_runtime_capabilities_provider_chk';
  IF cardinality(string_to_array(check_sql, providers)) <> 3 THEN
    RAISE EXCEPTION 'unexpected subscription capability provider checks';
  END IF;
  EXECUTE format('ALTER TABLE opengeni_private.subscription_runtime_capabilities
    DROP CONSTRAINT subscription_runtime_capabilities_provider_chk,
    ADD CONSTRAINT subscription_runtime_capabilities_provider_chk CHECK (%s) NOT VALID',
    replace(check_sql, providers, $$ARRAY['codex'::text, 'claude'::text, 'xai'::text, 'antigravity'::text, 'cursor'::text]$$));
END
$capabilities$;

-- Keep the exact immutable snapshot validator and the existing privileged
-- inventory query, changing only their closed enumerations. No new grants.
DO $routines$
DECLARE
  definition text;
BEGIN
  definition := pg_get_functiondef('subscription_personal_authority_v2_valid(jsonb)'::regprocedure);
  IF strpos(definition, $$jsonb_array_length(snapshot->'personal') > 4$$) = 0
     OR strpos(definition, $$IN ('codex', 'claude', 'xai', 'antigravity')$$) = 0 THEN
    RAISE EXCEPTION 'unexpected personal authority validator';
  END IF;
  EXECUTE replace(replace(definition, $$jsonb_array_length(snapshot->'personal') > 4$$,
    $$jsonb_array_length(snapshot->'personal') > 5$$), $$IN ('codex', 'claude', 'xai', 'antigravity')$$,
    $$IN ('codex', 'claude', 'xai', 'antigravity', 'cursor')$$);
  definition := pg_get_functiondef('opengeni_private.summarize_queued_turns_by_hold()'::regprocedure);
  IF strpos(definition, $$('capacity_wait:antigravity'::text)$$) = 0 THEN
    RAISE EXCEPTION 'unexpected capacity wait inventory';
  END IF;
  EXECUTE replace(definition, $$('capacity_wait:antigravity'::text)$$,
    $$('capacity_wait:antigravity'::text), ('capacity_wait:cursor'::text)$$);
END
$routines$;
