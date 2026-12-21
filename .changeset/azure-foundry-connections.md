---
"@opengeni/contracts": minor
"@opengeni/config": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/network": patch
"@opengeni/runtime": minor
---

OpenAI-compatible endpoints (workspace and organization) take two optional request options: `authHeader` (`authorization_bearer`, the default, or `api_key_header` to send the key as `api-key`) and `apiVersion` (a validated `api-version` query parameter on every request). Both are additive; an endpoint without them behaves as before. Migration 2080 adds the two nullable organization endpoint columns.

The Azure OpenAI connection accepts the resource endpoints Azure AI Foundry shows (`RESOURCE.cognitiveservices.azure.com`, `RESOURCE.services.ai.azure.com`, optionally with a project path) and stores them as the resource's v1 endpoint. A Foundry inference base URL ending in `/models` keeps that path.

Organization Azure OpenAI accounts can sign in with the host's managed identity: `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` (user-assigned through `AZURE_CLIENT_ID`, system-assigned otherwise). There is no fallback to another credential, and startup refuses the setting without `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`. `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` limits the deployment's identity to named Azure OpenAI resources, checked on save and on every request. A managed identity endpoint that refuses the identity (400, 401 or 403, such as a wrong `AZURE_CLIENT_ID`; a 404 stays temporary because the instance metadata service answers 404 while it updates) is now a non-retryable rejection: setup answers 422 and runs fail as unavailable instead of being retried.
