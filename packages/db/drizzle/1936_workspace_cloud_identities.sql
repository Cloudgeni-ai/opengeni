-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: the federation check is on a column added in this same statement with a constant default, so every existing row passes, and workspace_aws_roles holds at most one row per workspace.
-- Workspace cloud identities (docs/credentials.md, "Cloud identities") and
-- cloud secret stores as vault providers (docs/external-vaults.md).
--
-- 1. workspace_cloud_identities: the Azure app registration (or managed
--    identity) and the GCP workload identity provider a workspace's agent
--    commands and cloud vaults use. Opengeni signs a short-lived token for
--    the workspace with its organization's identity issuer key, and the
--    cloud exchanges it for its own short-lived token. No secret is stored:
--    tenant, client, provider and account names are identifiers.
-- 2. workspace_aws_roles.federation: `external_id` (the existing behaviour:
--    the deployment's AWS identity calls AssumeRole with the external ID) or
--    `web_identity` (AssumeRoleWithWebIdentity with the Opengeni token).
--    Existing rows keep `external_id`.
-- 3. Vaults gain three read-only external sources: awssecretsmanager,
--    azurekeyvault and gcpsecretmanager.
-- 4. organization_identity_issuers can rotate its signing key: a next key
--    is published before it signs, and the previous key stays published.
--
-- Rolling: a new FORCE-RLS table with runtime DML only; a new column with a
-- constant default that the previous release never reads or writes (its
-- upsert names columns, so new rows still get the default); wider CHECK
-- constraints and a wider list in link_provider_vault, which the previous
-- release never exercises with the new sources; nullable issuer columns the
-- previous release neither reads nor writes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE workspace_cloud_identities (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  cloud text NOT NULL,
  settings jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_by_subject_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_cloud_identities_pkey PRIMARY KEY (id),
  CONSTRAINT workspace_cloud_identities_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT workspace_cloud_identities_cloud_chk CHECK (cloud IN ('azure', 'gcp')),
  CONSTRAINT workspace_cloud_identities_settings_chk CHECK (
    jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 4096
  ),
  CONSTRAINT workspace_cloud_identities_subject_chk CHECK (
    created_by_subject_id IS NULL OR octet_length(created_by_subject_id) BETWEEN 1 AND 1024
  )
);
CREATE UNIQUE INDEX workspace_cloud_identities_workspace_cloud_uq
  ON workspace_cloud_identities (workspace_id, cloud);
COMMENT ON TABLE workspace_cloud_identities IS 'The Azure and GCP identities a workspace''s agent commands and cloud vaults use through Opengeni-signed workspace tokens.';

ALTER TABLE workspace_cloud_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_cloud_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_cloud_identities_workspace_scope ON workspace_cloud_identities
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE workspace_cloud_identities FROM PUBLIC;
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
    EXECUTE format('REVOKE ALL ON TABLE workspace_cloud_identities FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workspace_cloud_identities TO %I', application_role);
  END LOOP;
END $$;

ALTER TABLE workspace_aws_roles
  ADD COLUMN federation text NOT NULL DEFAULT 'external_id'
  CONSTRAINT workspace_aws_roles_federation_chk CHECK (federation IN ('external_id', 'web_identity'));

ALTER TABLE organization_identity_issuers
  ADD COLUMN next_key_id text,
  ADD COLUMN next_public_jwk jsonb,
  ADD COLUMN next_private_key_encrypted text,
  ADD COLUMN previous_key_id text,
  ADD COLUMN previous_public_jwk jsonb,
  ADD COLUMN rotated_at timestamptz,
  ADD COLUMN next_published_at timestamptz;

-- Cloud secret stores link like any connected provider: a provider vault
-- reference and a connection.
ALTER TABLE vaults DROP CONSTRAINT vaults_source_check;
ALTER TABLE vaults ADD CONSTRAINT vaults_source_check CHECK (source = ANY (ARRAY[
  'opengeni', 'onepassword', 'host', 'external', 'protonpass', 'keeper', 'bitwarden',
  'awssecretsmanager', 'azurekeyvault', 'gcpsecretmanager'
]::text[])) NOT VALID;
ALTER TABLE vaults DROP CONSTRAINT vaults_provider_shape;
ALTER TABLE vaults ADD CONSTRAINT vaults_provider_shape CHECK (
  (source = 'opengeni' AND provider_vault_ref IS NULL AND provider_connection_id IS NULL
    AND mode = 'read_write')
  OR (source = ANY (ARRAY['onepassword', 'external', 'protonpass', 'keeper', 'bitwarden',
      'awssecretsmanager', 'azurekeyvault', 'gcpsecretmanager']::text[])
    AND provider_vault_ref IS NOT NULL AND provider_connection_id IS NOT NULL)
  OR (source = 'host' AND provider_vault_ref IS NOT NULL AND provider_connection_id IS NULL)
) NOT VALID;
-- 1937 validates both in its own transaction.

-- link_provider_vault accepts the new sources. The routine is recreated from
-- its installed definition with exactly these replacements, so its owner,
-- grants, settings and the install's schema names stay as they are. Rerunning
-- changes nothing.
DO $migration$
DECLARE
  routine regprocedure := pg_catalog.to_regprocedure(
    pg_catalog.quote_ident(pg_catalog.current_schema()) || '.link_provider_vault(jsonb,jsonb)'
  );
  definition text;
  sources_before constant text :=
    $s$IF link_source NOT IN ('onepassword', 'host', 'external', 'protonpass', 'keeper', 'bitwarden')$s$;
  sources_after constant text :=
    $s$IF link_source NOT IN ('onepassword', 'host', 'external', 'protonpass', 'keeper', 'bitwarden', 'awssecretsmanager', 'azurekeyvault', 'gcpsecretmanager')$s$;
  labels_before constant text := $s$WHEN 'bitwarden' THEN 'Bitwarden'$s$;
  labels_after constant text :=
    $s$WHEN 'bitwarden' THEN 'Bitwarden' WHEN 'awssecretsmanager' THEN 'AWS Secrets Manager' WHEN 'azurekeyvault' THEN 'Azure Key Vault' WHEN 'gcpsecretmanager' THEN 'Google Secret Manager'$s$;
BEGIN
  IF routine IS NULL THEN
    RAISE EXCEPTION 'link_provider_vault(jsonb,jsonb) is missing';
  END IF;
  definition := pg_catalog.pg_get_functiondef(routine);
  IF pg_catalog.strpos(definition, sources_after) > 0 THEN
    RETURN;
  END IF;
  IF pg_catalog.strpos(definition, sources_before) = 0
    OR pg_catalog.strpos(definition, labels_before) = 0 THEN
    RAISE EXCEPTION 'link_provider_vault does not have the body this migration expects';
  END IF;
  definition := pg_catalog.replace(definition, sources_before, sources_after);
  definition := pg_catalog.replace(definition, labels_before, labels_after);
  EXECUTE definition;
END
$migration$;
