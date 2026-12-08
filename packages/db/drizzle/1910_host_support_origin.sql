-- deployment-mode: rolling
-- The previous API cannot accept support inputs; the previous worker can keep
-- claiming ordinary turns, but must not consume work it cannot constrain.
SET LOCAL lock_timeout = '5s';

ALTER TABLE session_events ADD COLUMN host_support_origin jsonb;
ALTER TABLE session_goals ADD COLUMN resume_host_support_origins jsonb;

CREATE FUNCTION guard_host_support_turn_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.initiator_context ? 'hostSupportOrigins'
    AND current_setting('opengeni.host_support_protocol_v1', true) IS DISTINCT FROM '1'
    AND (NEW.status = 'running' OR (
      TG_OP = 'UPDATE' AND OLD.status = 'queued' AND NEW.status = 'superseded'
      AND current_setting('opengeni.session_inference_claim', true) = '1'
    ))
  THEN
    RAISE EXCEPTION 'turn requires host support protocol v1' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION guard_host_support_turn_claim() FROM PUBLIC;

CREATE TRIGGER host_support_turn_claim_guard
  BEFORE INSERT OR UPDATE OF status, initiator_context ON session_turns
  FOR EACH ROW EXECUTE FUNCTION guard_host_support_turn_claim();

CREATE FUNCTION guard_host_support_attempt_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF current_setting('opengeni.host_support_protocol_v1', true) IS DISTINCT FROM '1'
    AND EXISTS (
      SELECT 1 FROM session_turns
      WHERE workspace_id = NEW.workspace_id AND session_id = NEW.session_id
        AND id = NEW.turn_id AND initiator_context ? 'hostSupportOrigins'
    )
  THEN
    RAISE EXCEPTION 'attempt requires host support protocol v1' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION guard_host_support_attempt_claim() FROM PUBLIC;

CREATE TRIGGER host_support_attempt_claim_guard
  BEFORE INSERT ON session_turn_attempts
  FOR EACH ROW EXECUTE FUNCTION guard_host_support_attempt_claim();

CREATE FUNCTION guard_host_support_inbox_delivery() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.state = 'delivered' AND OLD.state = 'pending'
    AND NEW.lineage ? 'hostSupportOrigins'
    AND current_setting('opengeni.host_support_protocol_v1', true) IS DISTINCT FROM '1'
  THEN
    RAISE EXCEPTION 'inbox delivery requires host support protocol v1' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION guard_host_support_inbox_delivery() FROM PUBLIC;

CREATE TRIGGER host_support_inbox_delivery_guard
  BEFORE UPDATE OF state ON session_system_updates
  FOR EACH ROW EXECUTE FUNCTION guard_host_support_inbox_delivery();
