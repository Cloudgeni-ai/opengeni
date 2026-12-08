-- deployment-mode: rolling
-- Chat deletion keeps its atomic cascade but takes the workspace-control
-- prefix shared. New membership and first lease materialization take the
-- existing sandbox-lease-admission key for their exact group. Retirement
-- receipts stop an admission whose earlier read preceded a committed delete.
-- Previous binaries already take the lease key on materialization, and their
-- session inserts meet the same trigger. Their delete path stays unchanged.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE retired_session_sandbox_groups (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  sandbox_group_id uuid NOT NULL,
  CONSTRAINT retired_session_sandbox_groups_pkey PRIMARY KEY (workspace_id, sandbox_group_id),
  CONSTRAINT retired_session_sandbox_groups_workspace_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE
);
COMMENT ON TABLE retired_session_sandbox_groups IS
  'Sandbox group IDs retired by atomic tree deletion; only the workspace lifecycle removes them.';

ALTER TABLE retired_session_sandbox_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE retired_session_sandbox_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON retired_session_sandbox_groups
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE retired_session_sandbox_groups FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE retired_session_sandbox_groups FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE retired_session_sandbox_groups TO %I', application_role);
  END LOOP;
END $$;

CREATE FUNCTION opengeni_private.fence_retired_session_sandbox_group() RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
DECLARE
  retired boolean;
  inserted integer;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.workspace_id IS NOT DISTINCT FROM OLD.workspace_id
    AND NEW.sandbox_group_id IS NOT DISTINCT FROM OLD.sandbox_group_id THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(
    'sandbox-lease-admission:' || NEW.workspace_id::text || ':' || NEW.sandbox_group_id::text, 0));
  -- This volatile trigger reads after the lock. With a fixed transaction
  -- snapshot, instead probe the unique index and roll the placeholder back
  -- (the same pattern used for retired session IDs in 1871). PostgreSQL can
  -- instead raise a serialization failure for a newer conflicting receipt.
  IF current_setting('transaction_isolation') IN ('read committed', 'read uncommitted') THEN
    EXECUTE format('SELECT EXISTS (SELECT FROM %I.retired_session_sandbox_groups '
      'WHERE workspace_id = $1 AND sandbox_group_id = $2)', TG_TABLE_SCHEMA)
      INTO retired USING NEW.workspace_id, NEW.sandbox_group_id;
  ELSE
    BEGIN
      EXECUTE format('INSERT INTO %I.retired_session_sandbox_groups '
        '(account_id, workspace_id, sandbox_group_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        TG_TABLE_SCHEMA) USING NEW.account_id, NEW.workspace_id, NEW.sandbox_group_id;
      GET DIAGNOSTICS inserted = ROW_COUNT;
      retired := inserted = 0;
      RAISE SQLSTATE 'OGR01';
    EXCEPTION WHEN SQLSTATE 'OGR01' THEN
      NULL;
    END;
  END IF;
  IF retired THEN
    RAISE EXCEPTION 'sandbox group no longer exists in this workspace' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION opengeni_private.fence_retired_session_sandbox_group() FROM PUBLIC;

-- PostgreSQL fires triggers of the same kind in name order. Run after
-- sessions_refuse_deleted_id so a retired session ID still reports a session
-- ID conflict even if its default sandbox group (the same UUID) is retired.
-- The inserted/updated row is still uncommitted; the group fence and fresh
-- receipt check must pass before it can become visible.
CREATE TRIGGER zz_session_sandbox_group_admission
  AFTER INSERT OR UPDATE OF workspace_id, sandbox_group_id ON sessions
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.fence_retired_session_sandbox_group();
CREATE TRIGGER zz_lease_sandbox_group_admission
  BEFORE INSERT OR UPDATE OF workspace_id, sandbox_group_id ON sandbox_leases
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.fence_retired_session_sandbox_group();
