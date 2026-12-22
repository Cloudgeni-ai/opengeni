-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: both tables hold a few curated models per organization or workspace, and every existing row has a null definition, so validating these checks here is instant.
-- An organization's or workspace's custom model can carry its own live model
-- definition (docs/model-providers.md, "Live model definitions"): limits,
-- reasoning efforts and default, capabilities, Claude wire features and
-- labels. It wins over the deployment catalog and the compiled profile of the
-- same model, so an administrator can add and tune a model without a code
-- change. Null for every existing row: the model keeps its definition.
--
-- Rolling: one nullable column per table and a check that every existing row
-- (null) satisfies. The previous release never reads or writes it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE organization_model_provider_custom_models
  ADD COLUMN definition jsonb;

COMMENT ON COLUMN organization_model_provider_custom_models.definition IS
  'The model''s own live definition (limits, reasoning efforts, capabilities, Claude wire features, labels), validated before it is stored; null when it keeps the deployment and compiled definition.';

ALTER TABLE organization_model_provider_custom_models
  ADD CONSTRAINT organization_model_provider_custom_models_definition_chk CHECK (
    definition IS NULL OR jsonb_typeof(definition) = 'object'
  );

ALTER TABLE workspace_gateway_custom_models
  ADD COLUMN definition jsonb;

COMMENT ON COLUMN workspace_gateway_custom_models.definition IS
  'The model''s own live definition (limits, reasoning efforts, capabilities, Claude wire features, labels), validated before it is stored; null when it keeps the deployment and compiled definition.';

ALTER TABLE workspace_gateway_custom_models
  ADD CONSTRAINT workspace_gateway_custom_models_definition_chk CHECK (
    definition IS NULL OR jsonb_typeof(definition) = 'object'
  );
