-- deployment-mode: rolling
-- A person may change an email before approving it (docs/decision-cards.md,
-- "Edited text"). connector_action_requests keeps their version beside the
-- call the agent wrote:
--
-- * approved_edits: the fields the person changed, null when the action was
--   approved as it was.
-- * call_fingerprint: the fingerprint of the agent's own call, set only with
--   approved_edits. action_fingerprint is then the approved version's.
--
-- Both are nullable without a default, so no row is rewritten. The previous
-- release never sets them. It compares action_fingerprint with the call it
-- resumes, so it refuses to run an edited action instead of running the text
-- the person replaced.
--
-- The immutability trigger lets the three change together, once, by the
-- approval itself; without edits it checks exactly what the 1114 version did.
--
-- What a person typed can hold a secret, so scrubbing one out of a session's
-- history (1091) may also rewrite approved_edits, under its own marker and
-- with nothing else in the row changed. Both fingerprints stay: they name the
-- version that was approved.
SET LOCAL lock_timeout = '5s';
ALTER TABLE connector_action_requests ADD COLUMN IF NOT EXISTS approved_edits jsonb;
ALTER TABLE connector_action_requests ADD COLUMN IF NOT EXISTS call_fingerprint text;

CREATE OR REPLACE FUNCTION opengeni_private.prevent_connector_action_request_identity_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id
    OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    OR NEW.session_id IS DISTINCT FROM OLD.session_id
    OR NEW.turn_id IS DISTINCT FROM OLD.turn_id
    OR NEW.creation_attempt_id IS DISTINCT FROM OLD.creation_attempt_id
    OR NEW.creation_execution_generation IS DISTINCT FROM OLD.creation_execution_generation
    OR NEW.approval_id IS DISTINCT FROM OLD.approval_id
    OR NEW.initiator_kind IS DISTINCT FROM OLD.initiator_kind
    OR NEW.initiator_subject_id IS DISTINCT FROM OLD.initiator_subject_id
    OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
    OR NEW.connection_version IS DISTINCT FROM OLD.connection_version
    OR NEW.server_id IS DISTINCT FROM OLD.server_id
    OR NEW.tool_name IS DISTINCT FROM OLD.tool_name
    OR NEW.action_name IS DISTINCT FROM OLD.action_name
    OR NEW.policy_id IS DISTINCT FROM OLD.policy_id
    OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
    OR NEW.policy_source IS DISTINCT FROM OLD.policy_source
    OR NEW.policy_decision IS DISTINCT FROM OLD.policy_decision
  THEN
    RAISE EXCEPTION 'connector action request identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.approved_edits IS DISTINCT FROM OLD.approved_edits
    AND current_setting('opengeni.session_secret_redaction', true) = 'v1'
    AND jsonb_typeof(OLD.approved_edits) = 'object'
    AND jsonb_typeof(NEW.approved_edits) = 'object'
    AND to_jsonb(NEW) - 'approved_edits' = to_jsonb(OLD) - 'approved_edits'
  THEN
    RETURN NEW;
  END IF;
  IF (NEW.action_fingerprint IS DISTINCT FROM OLD.action_fingerprint
      OR NEW.call_fingerprint IS DISTINCT FROM OLD.call_fingerprint
      OR NEW.approved_edits IS DISTINCT FROM OLD.approved_edits)
    AND (OLD.status = 'pending'
      AND OLD.decision IS NULL
      AND OLD.input_round = 0
      AND OLD.call_fingerprint IS NULL
      AND OLD.approved_edits IS NULL
      AND NEW.status = 'approved'
      AND NEW.input_round = 0
      AND NEW.approved_edits IS NOT NULL
      AND NEW.call_fingerprint = OLD.action_fingerprint) IS NOT TRUE
  THEN
    RAISE EXCEPTION 'connector action request identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.input_round IS DISTINCT FROM OLD.input_round THEN
    IF NEW.input_round <> OLD.input_round + 1
      OR OLD.status <> 'executing'
      OR NEW.status <> 'pending'
      OR NEW.decision IS NOT NULL
      OR NEW.execution_attempt_id IS NOT NULL
    THEN
      RAISE EXCEPTION 'connector action input round advances only from executing to an undecided pending request'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.execution_attempt_id IS NOT NULL AND (
    NEW.execution_attempt_id IS DISTINCT FROM OLD.execution_attempt_id
    OR NEW.execution_attempt_generation IS DISTINCT FROM OLD.execution_attempt_generation
  ) THEN
    RAISE EXCEPTION 'connector action execution attempt is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.decision IS NOT NULL AND (
    NEW.decision IS DISTINCT FROM OLD.decision
    OR NEW.decision_by_subject_id IS DISTINCT FROM OLD.decision_by_subject_id
    OR NEW.decision_event_id IS DISTINCT FROM OLD.decision_event_id
    OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
    OR NEW.decision_by_kind IS DISTINCT FROM OLD.decision_by_kind
    OR NEW.decision_by_signed_in_person IS DISTINCT FROM OLD.decision_by_signed_in_person
  ) THEN
    RAISE EXCEPTION 'connector action approval decision is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
