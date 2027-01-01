-- deployment-mode: rolling
-- With decision cards, an email that waits for a person's approval no longer
-- holds the agent's turn (docs/decision-cards.md, "Approvals and email"). The
-- action stays the connector_action_requests row it is. This table says that
-- its approval outlives the turn, and which later attempt ran it: that row's
-- own execution attempt must belong to the turn that asked.
--
-- Rolling: a new table that the previous release never touches.
-- contract-step: the previous release is unaffected; every revoke is on what this file creates.

CREATE TABLE connector_action_waits (
  request_id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The chat was stopped or archived, or the agent took the email back.
  closed_at timestamptz,
  -- Set once, before the provider is called: from then on it never runs again.
  execution_turn_id uuid,
  execution_attempt_id uuid,
  execution_started_at timestamptz,
  CONSTRAINT connector_action_waits_pkey PRIMARY KEY (request_id),
  CONSTRAINT connector_action_waits_request_fk FOREIGN KEY (request_id)
    REFERENCES connector_action_requests(id) ON DELETE CASCADE,
  CONSTRAINT connector_action_waits_execution_check CHECK (
    (execution_turn_id IS NULL AND execution_attempt_id IS NULL AND execution_started_at IS NULL)
    OR (execution_turn_id IS NOT NULL AND execution_attempt_id IS NOT NULL
      AND execution_started_at IS NOT NULL AND closed_at IS NULL))
);
COMMENT ON TABLE connector_action_waits IS 'Actions whose approval a person may give after the turn that asked has gone on or ended.';
CREATE INDEX connector_action_waits_open_idx ON connector_action_waits (session_id, created_at)
  WHERE closed_at IS NULL AND execution_started_at IS NULL;

ALTER TABLE connector_action_waits ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_action_waits FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON connector_action_waits
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY session_visibility_isolation ON connector_action_waits AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE connector_action_waits FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE connector_action_waits FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE connector_action_waits TO %I', application_role);
  END LOOP;
END
$grants$;
