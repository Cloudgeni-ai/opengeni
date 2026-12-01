-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: organization_model_provider_connections holds one row per organization and provider kind plus a few OpenAI-compatible endpoints, so validating this check here is instant.
-- An organization's OpenAI-compatible endpoint can have an http base URL
-- (a local Ollama or LM Studio server) where the deployment allows private
-- network targets (self-host). The API decides which URLs a deployment
-- accepts; this check keeps only the shape.
--
-- Rolling: a wider check every existing row satisfies. The previous release
-- refuses http when it calls an endpoint, so an http row fails closed there.
-- It reads a keyless endpoint's no-key marker as a key and sends it as a
-- bearer to that endpoint, which a keyless server ignores.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE organization_model_provider_connections
  DROP CONSTRAINT organization_model_provider_connections_endpoint_chk,
  ADD CONSTRAINT organization_model_provider_connections_endpoint_chk CHECK (
    (provider_kind IN ('azure_openai', 'openai_compatible')) = (endpoint IS NOT NULL)
    AND (
      endpoint IS NULL
      OR (provider_kind = 'azure_openai'
        AND endpoint ~ '^https://[a-z0-9-]+\.openai\.azure\.com/openai/v1$')
      OR (provider_kind = 'openai_compatible'
        AND octet_length(endpoint) BETWEEN 8 AND 2048 AND endpoint ~ '^https?://[!-~]+$')
    )
  );
