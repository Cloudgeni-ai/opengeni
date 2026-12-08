-- deployment-mode: rolling
-- Durable cleanup of a deleted workspace's data outside Postgres (docs/site-data.md,
-- "Workspace deletion"). Site SQL databases live in Durable Objects, and app
-- package files and Site Data files in object storage; their rows cascade with
-- the workspace, so until now the API read their addresses before the
-- deletion and removed them after it, best effort: a failed read or removal
-- left the data behind for good.
--
-- The deletion transaction now writes one row per external object here, in
-- the same transaction as the cascade, pre-claimed by the request that
-- deletes the workspace. That request removes the objects right after the
-- commit and deletes each row whose object is gone; a failure releases the
-- row with a backoff. No foreign key: a row outlives its workspace.
--
-- The API's retry pass lists due rows across workspaces outside any
-- workspace context, like the app package export sweeper (1542); inside a
-- workspace or account context a query sees only that workspace's rows, and
-- every claim, delete and release needs the row's own workspace context.
-- Rows hold only the addresses of a deleted workspace's objects.
--
-- Rolling: a new FORCE-RLS table with runtime DML only and its queue wake
-- trigger. The previous release never reads it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE workspace_deletion_cleanup_outbox (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  kind text NOT NULL,
  target_key text NOT NULL,
  bucket text,
  claim_id uuid,
  claim_until timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_deletion_cleanup_outbox_pkey PRIMARY KEY (id),
  CONSTRAINT workspace_deletion_cleanup_outbox_kind_chk CHECK (
    (kind = 'site_sql' AND bucket IS NULL)
    OR (kind = 'object' AND bucket IS NOT NULL AND octet_length(bucket) BETWEEN 1 AND 255)
  ),
  CONSTRAINT workspace_deletion_cleanup_outbox_target_chk CHECK (
    octet_length(target_key) BETWEEN 1 AND 4096
  ),
  CONSTRAINT workspace_deletion_cleanup_outbox_claim_chk CHECK (
    (claim_id IS NULL AND claim_until IS NULL) OR (claim_id IS NOT NULL AND claim_until IS NOT NULL)
  ),
  CONSTRAINT workspace_deletion_cleanup_outbox_attempts_chk CHECK (attempt_count >= 0),
  CONSTRAINT workspace_deletion_cleanup_outbox_error_chk CHECK (
    last_error IS NULL OR octet_length(last_error) <= 8192
  )
);
CREATE UNIQUE INDEX workspace_deletion_cleanup_outbox_target_uq
  ON workspace_deletion_cleanup_outbox (workspace_id, kind, target_key);
CREATE INDEX workspace_deletion_cleanup_outbox_due_idx
  ON workspace_deletion_cleanup_outbox (next_attempt_at, claim_until, id);
COMMENT ON TABLE workspace_deletion_cleanup_outbox IS
  'Objects outside Postgres (Site SQL Durable Objects, stored files) a deleted workspace still owns, removed and settled after the deletion commits.';

ALTER TABLE workspace_deletion_cleanup_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_deletion_cleanup_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON workspace_deletion_cleanup_outbox
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY sweeper_read ON workspace_deletion_cleanup_outbox FOR SELECT USING (
  opengeni_private.current_workspace_id() IS NULL
  AND opengeni_private.current_account_id() IS NULL
);

REVOKE ALL ON TABLE workspace_deletion_cleanup_outbox FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE workspace_deletion_cleanup_outbox FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workspace_deletion_cleanup_outbox TO %I',
      application_role);
  END LOOP;
END $$;

CREATE TRIGGER workspace_deletion_cleanup_outbox_wake_v1
  AFTER INSERT ON workspace_deletion_cleanup_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('workspace_deletion_cleanup');
