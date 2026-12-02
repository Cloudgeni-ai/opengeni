---
"@opengeni/core": patch
"@opengeni/api-router": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Models that use the deployment's own identity, Amazon Bedrock (AWS IAM) and Azure OpenAI with an AD token, workload identity or managed identity, are now ready and selectable in the workspace model catalog and the model picker. Before, nothing ever marked their credential ready, so the catalog reported `credential_not_ready` and the composer showed "Connect a model". The credential is still acquired for each request, so a broken identity fails the turn with the provider's error instead of hiding the models.

A deployment whose only models are on Amazon Bedrock can now run turns: the worker no longer needs an `OPENAI_API_KEY` to set up a Bedrock model, and the Bedrock provider's SDK client never sends a credential of its own. When Opengeni cannot get AWS credentials, the turn fails with "Amazon Bedrock could not get AWS credentials for this deployment (<AWS error name>)" instead of the AWS SDK's raw message; the full error stays in the logs.

`@opengeni/core` and `@opengeni/api-router` no longer export `ModelCredentialReadinessObservation`, and `MODEL_CREDENTIAL_READINESS_OBSERVATION_MAX_AGE_MS` is renamed `MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS`. The workspace model selection input drops `credentialReadinessObservations` (nothing supplied it) and renames `credentialReadinessMaxAgeMs` to `observationMaxAgeMs`, which governs provider-health observations. These are server-internal; the public API and SDK are unchanged.
