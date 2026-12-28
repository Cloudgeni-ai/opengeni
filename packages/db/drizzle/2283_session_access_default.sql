-- deployment-mode: rolling
-- A person's own choice for one workspace: sessions they start there get full
-- access in it (2282) from the start. A row means yes; the session gets its
-- own session_workspace_access row in the transaction that creates it. The
-- previous release reads neither, so its new sessions ask as before.
--
-- The organization's switch covers the choice too: turning it off removes it
-- with the sessions' access. So does turning it on, which clears what a
-- session created at the same moment as the switch went off may have kept:
-- turning it on again never restores anything.

SET LOCAL lock_timeout = '5s';

CREATE TABLE session_workspace_access_defaults (
  workspace_id uuid NOT NULL,
  subject_id text NOT NULL,
  account_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_workspace_access_defaults_pkey PRIMARY KEY (workspace_id, subject_id),
  CONSTRAINT session_workspace_access_defaults_subject_check
    CHECK (char_length(subject_id) BETWEEN 1 AND 1024),
  CONSTRAINT session_workspace_access_defaults_workspace_account_fk
    FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE session_workspace_access_defaults IS 'People whose new sessions in a workspace start with full access in it.';

CREATE INDEX session_workspace_access_defaults_account_idx
  ON session_workspace_access_defaults (account_id);

ALTER TABLE session_workspace_access_defaults ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_workspace_access_defaults FORCE ROW LEVEL SECURITY;
-- By organization, like session_workspace_access: the switch removes every row.
CREATE POLICY session_workspace_access_defaults_account ON session_workspace_access_defaults
  USING (account_id = opengeni_private.current_account_id())
  WITH CHECK (account_id = opengeni_private.current_account_id());

-- The function 2282's trigger runs when the switch goes off, now for both.
DO $switch$
BEGIN
  EXECUTE format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.end_session_workspace_access_v1() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, %1$I, pg_temp
        AS $body$BEGIN
      DELETE FROM session_workspace_access given WHERE given.account_id = NEW.account_id;
      DELETE FROM session_workspace_access_defaults chosen
        WHERE chosen.account_id = NEW.account_id;
      RETURN NULL;
    END
    $body$
  $definition$, current_schema());
END
$switch$;

CREATE TRIGGER organization_agent_admin_access_start_without_workspace_access
  AFTER UPDATE ON organization_agent_admin_access
  FOR EACH ROW WHEN (NEW.session_admin_access_allowed AND NOT OLD.session_admin_access_allowed)
  EXECUTE FUNCTION opengeni_private.end_session_workspace_access_v1();

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE session_workspace_access_defaults FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE session_workspace_access_defaults FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_workspace_access_defaults TO %I',
      application_role);
  END LOOP;
END
$grants$;
