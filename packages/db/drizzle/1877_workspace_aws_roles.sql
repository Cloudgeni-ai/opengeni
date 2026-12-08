-- deployment-mode: rolling
-- Workspace AWS IAM roles (docs/credentials.md, "AWS IAM roles"). A
-- workspace admin names one IAM role; the worker assumes it with the
-- deployment's own AWS identity and gives agent commands short-lived,
-- renewed credentials. Opengeni generates the external ID once per
-- workspace, so one tenant can never present another tenant's external ID.
-- No secret is stored: the role ARN and external ID are identifiers.
--
-- Rolling: a new FORCE-RLS table with runtime DML only. The previous release
-- never reads it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE workspace_aws_roles (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  role_arn text NOT NULL,
  external_id text NOT NULL,
  region text,
  duration_seconds integer,
  enabled boolean NOT NULL DEFAULT true,
  created_by_subject_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_aws_roles_pkey PRIMARY KEY (id),
  CONSTRAINT workspace_aws_roles_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT workspace_aws_roles_role_arn_chk CHECK (char_length(role_arn) BETWEEN 1 AND 2048),
  CONSTRAINT workspace_aws_roles_external_id_chk CHECK (char_length(external_id) BETWEEN 2 AND 1224),
  CONSTRAINT workspace_aws_roles_region_chk CHECK (region IS NULL OR char_length(region) BETWEEN 1 AND 64),
  CONSTRAINT workspace_aws_roles_duration_chk CHECK (
    duration_seconds IS NULL OR duration_seconds BETWEEN 900 AND 43200
  ),
  CONSTRAINT workspace_aws_roles_subject_chk CHECK (
    created_by_subject_id IS NULL OR octet_length(created_by_subject_id) BETWEEN 1 AND 1024
  )
);
CREATE UNIQUE INDEX workspace_aws_roles_workspace_uq ON workspace_aws_roles (workspace_id);
COMMENT ON TABLE workspace_aws_roles IS 'The IAM role a workspace''s agent commands assume, with its Opengeni-generated external ID.';

ALTER TABLE workspace_aws_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_aws_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_aws_roles_workspace_scope ON workspace_aws_roles
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE workspace_aws_roles FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE workspace_aws_roles FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workspace_aws_roles TO %I', application_role);
  END LOOP;
END $$;
