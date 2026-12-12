-- deployment-mode: rolling
-- Validates the checks 1949 added NOT VALID. Every existing row has the new
-- column null, so it satisfies them. VALIDATE takes SHARE UPDATE EXCLUSIVE,
-- so reads and writes continue during the scan.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';

ALTER TABLE organization_model_provider_custom_models
  VALIDATE CONSTRAINT organization_model_provider_custom_models_azure_deployment_chk;
ALTER TABLE connections VALIDATE CONSTRAINT connections_azure_deployment_chk;
