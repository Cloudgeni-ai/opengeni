-- deployment-mode: rolling
-- An Azure OpenAI deployment priced like a catalogue model (1401, 1402) can
-- say how it is deployed, because Azure prices the deployment types
-- differently: Global Standard is the catalogue rate, a Data Zone Standard
-- deployment in the US or EU zone costs more, and Regional Standard has no
-- verified rate for most models. Null (every existing row) means Global
-- Standard, the rate every row was priced at before. The column only refines
-- a `price_basis_model_id` and is read only with it. Setting it never changes
-- a model's version, so model ids and accepted turns stay as they are.
--
-- Rolling: a nullable column on each table and a check added NOT VALID in a
-- short transaction; 1950 validates them. The previous release never reads
-- or writes the column. A price it changes during the rollout may leave a
-- deployment behind on a row without a basis model; nothing reads it there,
-- and the new release writes the column with every price.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE organization_model_provider_custom_models
  ADD COLUMN price_basis_azure_deployment text;
ALTER TABLE connections
  ADD COLUMN price_basis_azure_deployment text;

COMMENT ON COLUMN organization_model_provider_custom_models.price_basis_azure_deployment IS
  'Azure OpenAI deployments priced from price_basis_model_id only: global, data_zone_us, data_zone_eu or regional, which sets the rate; null means Global Standard.';
COMMENT ON COLUMN connections.price_basis_azure_deployment IS
  'Workspace Azure OpenAI model keys priced from price_basis_model_id only: global, data_zone_us, data_zone_eu or regional, which sets the rate; null means Global Standard.';

ALTER TABLE organization_model_provider_custom_models
  ADD CONSTRAINT organization_model_provider_custom_models_azure_deployment_chk CHECK (
    price_basis_azure_deployment IS NULL
    OR (
      provider_kind = 'azure_openai'
      AND price_basis_azure_deployment IN ('global', 'data_zone_us', 'data_zone_eu', 'regional')
    )
  ) NOT VALID;
ALTER TABLE connections
  ADD CONSTRAINT connections_azure_deployment_chk CHECK (
    price_basis_azure_deployment IS NULL
    OR (
      subject_id IS NULL
      AND kind = 'api_key'
      AND metadata ? 'directModelProvider'
      AND price_basis_azure_deployment IN ('global', 'data_zone_us', 'data_zone_eu', 'regional')
    )
  ) NOT VALID;
