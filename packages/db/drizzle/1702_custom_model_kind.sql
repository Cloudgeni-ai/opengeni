-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: organization_model_provider_custom_models holds a few curated models per organization, so validating this check here is instant.
-- An organization's OpenAI or Azure OpenAI connection can name an embeddings
-- model (an Azure embeddings deployment) next to its chat models. `kind` says
-- which one a row is: chat models are offered to agents and chat
-- completions; embedding models only serve the embeddings endpoint. Every
-- existing row is a chat model.
--
-- Rolling: a column with a constant default (no table rewrite) and a check
-- every existing row satisfies. The previous release never reads it and its
-- inserts take the default.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE organization_model_provider_custom_models
  ADD COLUMN kind text NOT NULL DEFAULT 'chat';

COMMENT ON COLUMN organization_model_provider_custom_models.kind IS
  'chat for a model agents and chat completions can use; embedding (OpenAI and Azure OpenAI only) for a model that only serves the embeddings endpoint.';

ALTER TABLE organization_model_provider_custom_models
  ADD CONSTRAINT organization_model_provider_custom_models_kind_chk CHECK (
    kind IN ('chat', 'embedding')
    AND (kind = 'chat' OR provider_kind IN ('openai', 'azure_openai'))
  );
