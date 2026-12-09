-- deployment-mode: rolling
-- Admission into a subscription connection (a turn lease, a session binding,
-- an operation lease or request reservation) takes the connection's
-- `subscription-refresh:<connection>` advisory key only to order itself
-- against a disconnect: the guard then checks that the connection is still
-- active, and a disconnect holds the key exclusively while it revokes. The
-- guard held the key exclusively, so every admission on one connection waited
-- for every other one, including a plain lease renewal (the upsert rewrites
-- connection_id, holder_id and generation, so the trigger fires on it), and a
-- placement transaction that had inserted its lease kept every model request
-- on that connection queued until it committed.
--
-- Admissions now hold the key shared. Disconnect, designation changes,
-- connect and every credential refresh still take it exclusively, so each
-- admission stays ordered against all of them, and a refresh still holds
-- requests back until the rotated credential is stored. The turn checks in
-- this guard are ordered by the turn row (FOR SHARE) and the request
-- identity's unique index, not by this key, so concurrent admissions stay
-- correct. Nothing takes the shared admission and then asks for the key
-- exclusively in the same transaction: refresh, connect and disconnect take
-- it exclusively first, and the request source lock moves to shared with
-- this guard.
--
-- Rolling: a previous binary's request source lock still takes the key
-- exclusively before its insert, and a transaction's own exclusive hold admits
-- its shared request, so the previous release behaves as before.
-- CREATE OR REPLACE keeps the owner, the triggers and the EXECUTE grants;
-- the body is otherwise identical to the current definition.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $install$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.guard_subscription_disconnect_admission() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $$
BEGIN
  IF NEW.connection_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM opengeni_private.subscription_core_providers registry
    WHERE registry.provider = NEW.provider) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'subscription_operation_leases' THEN
    IF NEW.operation_kind IN ('model', 'credential_request') AND NEW.turn_id IS NOT NULL
        AND NEW.request_id IS NOT NULL THEN
      PERFORM 1 FROM session_turns turn WHERE turn.account_id = NEW.account_id
        AND turn.workspace_id = NEW.workspace_id AND turn.session_id = NEW.session_id
        AND turn.id = NEW.turn_id AND turn.active_attempt_id = NEW.attempt_id
        AND turn.execution_generation = NEW.generation AND turn.status = 'running'
        FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'model request no longer owns its exact attempt' USING ERRCODE = '42501';
      END IF;
      IF NEW.operation_kind = 'model' AND EXISTS (SELECT 1 FROM subscription_operation_leases prior
        WHERE prior.account_id = NEW.account_id AND prior.workspace_id = NEW.workspace_id
          AND prior.session_id = NEW.session_id AND prior.turn_id = NEW.turn_id
          AND prior.operation_kind = 'model'
          AND prior.request_id IS NOT NULL AND (prior.request_outcome = 'unknown'
            OR (prior.request_outcome = 'reserved' AND prior.attempt_id <> NEW.attempt_id))
          AND NOT EXISTS (SELECT 1 FROM session_turn_attempts attempt
            WHERE attempt.account_id = prior.account_id AND attempt.workspace_id = prior.workspace_id
              AND attempt.session_id = prior.session_id AND attempt.turn_id = prior.turn_id
              AND attempt.id = prior.attempt_id AND attempt.execution_generation < NEW.generation
              AND prior.provider = NEW.provider AND attempt.state = 'closed'
              AND attempt.outcome IN ('failed', 'interrupted_recoverable', 'lease_lost_recoverable'))) THEN
        RAISE EXCEPTION 'prior request outcome is unresolved' USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;
  -- Match the caller's turn-before-connection lock order. Shared: admissions
  -- order against disconnect and refresh (exclusive), not against each other.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('subscription-refresh:' || NEW.connection_id::text, 0));
  IF NOT EXISTS (SELECT 1 FROM subscription_connections connection
      WHERE connection.account_id = NEW.account_id AND connection.id = NEW.connection_id
        AND connection.disconnected_at IS NULL AND connection.status = 'active') THEN
    RAISE EXCEPTION 'subscription source is disconnected or unavailable' USING ERRCODE = '55000';
  END IF;
  IF TG_TABLE_NAME = 'subscription_operation_leases' THEN
    IF NEW.operation_kind = 'apps' AND NOT EXISTS (
      SELECT 1 FROM opengeni_private.resolve_subscription_codex_apps_designation(NEW.account_id, NEW.workspace_id) designated
      WHERE designated.connection_id = NEW.connection_id AND designated.status = 'active'
    ) THEN
      RAISE EXCEPTION 'Apps request requires its exact active designation' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
$create$, data_schema);
END
$install$;
