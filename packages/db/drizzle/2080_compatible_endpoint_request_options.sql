-- deployment-mode: rolling
-- online-safety-exception: constraint-validation: organization_model_provider_connections holds one row per organization and provider kind plus a few OpenAI-compatible endpoints, so validating these checks here is instant.
-- An organization's OpenAI-compatible endpoint can send its key as an
-- `api-key` header instead of `Authorization: Bearer`, and can add an
-- `api-version` query parameter to every request, as Azure AI Foundry's
-- model inference endpoints expect. Null keeps the bearer and no query.
--
-- Rolling: two nullable columns that only new endpoints set. The previous
-- release neither reads nor writes them, so it calls an endpoint that set
-- them with a bearer and no query; that request fails at the endpoint and
-- carries the key only to the URL the administrator connected.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE organization_model_provider_connections
  ADD COLUMN compatible_auth_header text,
  ADD COLUMN compatible_api_version text;

COMMENT ON COLUMN organization_model_provider_connections.compatible_auth_header IS
  'OpenAI-compatible endpoints only: how requests carry the key (authorization_bearer or api_key_header); null means authorization_bearer.';
COMMENT ON COLUMN organization_model_provider_connections.compatible_api_version IS
  'OpenAI-compatible endpoints only: the api-version query parameter every request carries; null for none.';

ALTER TABLE organization_model_provider_connections
  ADD CONSTRAINT organization_model_provider_compatible_auth_header_chk CHECK (
    compatible_auth_header IS NULL
    OR (provider_kind = 'openai_compatible'
      AND compatible_auth_header IN ('authorization_bearer', 'api_key_header'))
  ),
  ADD CONSTRAINT organization_model_provider_compatible_api_version_chk CHECK (
    compatible_api_version IS NULL
    OR (provider_kind = 'openai_compatible'
      AND compatible_api_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
  );
