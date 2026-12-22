-- deployment-mode: rolling
-- What an organization's usage of a model the deployment itself configures
-- costs, when the deployment gives it no price: a self-hosted deployment that
-- names its Azure OpenAI deployments in OPENGENI_OPENAI_ALLOWED_MODELS has
-- model ids no catalogue rate matches. An organization owner or admin sets
-- the catalogue model whose list rate it shares (an Azure deployment's base
-- model, optionally with its deployment type) or their own rate, exactly as
-- for the organization's own connected models. Usage estimates, Insights,
-- task limits and allowances counting unbilled usage use it; it never
-- becomes debit authority, never overrides an operator or catalogue price,
-- and is not part of any model's definition version.
--
-- A row whose price columns are all null is a cleared price; it keeps its
-- version so a later write still needs the version it last saw.
--
-- A new table only: the previous release neither reads nor writes it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS organization_deployment_model_list_prices (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  price_basis_model_id text,
  price_basis_azure_deployment text,
  list_pricing jsonb,
  version integer NOT NULL DEFAULT 1,
  updated_by_subject_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_deployment_model_list_prices_pkey PRIMARY KEY (account_id, model_id),
  CONSTRAINT organization_deployment_model_list_prices_model_id_chk
    CHECK (octet_length(model_id) BETWEEN 1 AND 256),
  CONSTRAINT organization_deployment_model_list_prices_version_chk CHECK (version >= 1),
  CONSTRAINT organization_deployment_model_list_prices_subject_chk
    CHECK (octet_length(updated_by_subject_id) BETWEEN 1 AND 512),
  CONSTRAINT organization_deployment_model_list_prices_price_chk CHECK (
    (price_basis_model_id IS NULL OR list_pricing IS NULL)
    AND (
      price_basis_model_id IS NULL
      OR (
        octet_length(price_basis_model_id) BETWEEN 1 AND 256
        AND price_basis_model_id ~ '^[!-~]+$'
      )
    )
    AND (list_pricing IS NULL OR jsonb_typeof(list_pricing) = 'object')
  ),
  CONSTRAINT organization_deployment_model_list_prices_azure_chk CHECK (
    price_basis_azure_deployment IS NULL
    OR (
      price_basis_model_id IS NOT NULL
      AND price_basis_azure_deployment IN ('global', 'data_zone_us', 'data_zone_eu', 'regional')
    )
  )
);
COMMENT ON TABLE organization_deployment_model_list_prices IS
  'An organization''s list price for a deployment-configured model the deployment leaves unpriced: a base catalogue model (price_basis_model_id, optionally price_basis_azure_deployment) or its own rate (list_pricing, USD micros per 1M tokens). Usage estimates only, never debit authority.';

-- The same visibility as the organization's own models: any workspace of the
-- organization reads it (execution prices its usage); without a workspace,
-- only an organization owner or admin.
ALTER TABLE organization_deployment_model_list_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_deployment_model_list_prices FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_model_provider_scope ON organization_deployment_model_list_prices
  USING (opengeni_private.organization_model_provider_scope_visible(account_id))
  WITH CHECK (opengeni_private.organization_model_provider_scope_visible(account_id));

REVOKE ALL ON TABLE organization_deployment_model_list_prices FROM PUBLIC;
DO $organization_deployment_model_list_prices_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE organization_deployment_model_list_prices FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE organization_deployment_model_list_prices TO %I', application_role);
  END LOOP;
END
$organization_deployment_model_list_prices_grants$;
