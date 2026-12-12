-- deployment-mode: rolling
-- Secret values in tool output (docs/secrets.md, "Secret values in tool
-- output"). Every saved secret a session's tools resolve leaves redaction
-- entries here: a keyed 128-bit HMAC of the value and of each encoded form,
-- the id of the key, the length and two short keyed hashes sealed with
-- AES-256-GCM (`sealed`), and the `Item/field` label the marker shows.
-- Never a value, and nothing usable without the server secret. Command
-- output stored for the session, and the output a background command
-- result carries, replace matches with `[redacted secret: Item/field]`.
-- Rows are never changed: the runtime role may only read and insert them,
-- and they go with their session or workspace.
--
-- Expand step. Rolling: a new FORCE-RLS table with runtime SELECT and
-- INSERT (the previous release's forward-compatible posture evaluator
-- accepts it). The previous
-- release never reads or writes it, so its command output is stored as
-- before. No rows are read or written.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE session_secret_redactions (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  mac text NOT NULL,
  key_id text NOT NULL,
  sealed text NOT NULL,
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Leading workspace_id also serves the workspace cascade below.
  CONSTRAINT session_secret_redactions_pkey PRIMARY KEY (workspace_id, session_id, mac),
  CONSTRAINT session_secret_redactions_mac_check CHECK (mac ~ '^[0-9a-f]{32}$'),
  CONSTRAINT session_secret_redactions_key_id_check CHECK (key_id ~ '^[0-9a-f]{16}$'),
  CONSTRAINT session_secret_redactions_sealed_check CHECK (char_length(sealed) BETWEEN 1 AND 256),
  CONSTRAINT session_secret_redactions_label_check CHECK (char_length(label) BETWEEN 1 AND 512),
  -- Workspaces before sessions, the usual lock order.
  CONSTRAINT session_secret_redactions_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT session_secret_redactions_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE session_secret_redactions IS 'Keyed fingerprints (never values) of saved secrets a session resolved, for hiding them in its tool output.';

ALTER TABLE session_secret_redactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_secret_redactions FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON session_secret_redactions
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
-- A private chat's rows are seen only by those who can see the chat.
CREATE POLICY session_visibility_isolation ON session_secret_redactions AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

REVOKE ALL ON TABLE session_secret_redactions FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    -- Older databases can still have default grants for newly created tables.
    EXECUTE format('REVOKE ALL ON TABLE session_secret_redactions FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE session_secret_redactions TO %I', application_role);
  END LOOP;
END $$;
