-- deployment-mode: rolling
-- Full access in one workspace: a chat's agent makes changes in the chat's own
-- workspace as the person who gave it, without asking each time. Anything that
-- reaches outside the workspace still asks (docs/mcp-surfaces.md).
--
-- It has its own table rather than a column on session_admin_access, because
-- the previous release reads every row there as full access everywhere. It
-- never reads this one, so there the chat asks as if nothing were given.
--
-- The organization's one switch covers both. The previous release only removes
-- session_admin_access rows when it is turned off, so a trigger removes these.
-- contract-step: the previous release never reads this table, and the trigger it runs only deletes from it.

SET LOCAL lock_timeout = '5s';

CREATE TABLE session_workspace_access (
  session_id uuid NOT NULL,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  granted_by_subject_id text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  -- When it ends by itself; null means no time limit.
  expires_at timestamptz,
  CONSTRAINT session_workspace_access_pkey PRIMARY KEY (session_id),
  CONSTRAINT session_workspace_access_granted_by_check
    CHECK (char_length(granted_by_subject_id) BETWEEN 1 AND 1024),
  -- Workspaces before sessions, the usual lock order.
  CONSTRAINT session_workspace_access_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT session_workspace_access_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE session_workspace_access IS 'Chats whose agent makes changes in the chat''s own workspace as the person who gave it, without asking each time.';

CREATE INDEX session_workspace_access_account_idx ON session_workspace_access (account_id);

ALTER TABLE session_workspace_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_workspace_access FORCE ROW LEVEL SECURITY;
-- By organization, like session_admin_access: turning the switch off removes
-- every workspace's rows.
CREATE POLICY session_workspace_access_account ON session_workspace_access
  USING (account_id = opengeni_private.current_account_id())
  WITH CHECK (account_id = opengeni_private.current_account_id());

DO $switch$
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION opengeni_private.end_session_workspace_access_v1() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, %1$I, pg_temp
        AS $body$BEGIN
      DELETE FROM session_workspace_access given WHERE given.account_id = NEW.account_id;
      RETURN NULL;
    END
    $body$
  $definition$, current_schema());
END
$switch$;

REVOKE ALL ON FUNCTION opengeni_private.end_session_workspace_access_v1() FROM PUBLIC;

CREATE TRIGGER organization_agent_admin_access_end_workspace_access
  AFTER INSERT OR UPDATE ON organization_agent_admin_access
  FOR EACH ROW WHEN (NOT NEW.session_admin_access_allowed)
  EXECUTE FUNCTION opengeni_private.end_session_workspace_access_v1();

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE session_workspace_access FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE session_workspace_access FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_workspace_access TO %I', application_role);
  END LOOP;
END
$grants$;
