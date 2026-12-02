---
"@opengeni/core": patch
"@opengeni/api-router": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Models that use the deployment's own identity, Amazon Bedrock (AWS IAM) and Azure OpenAI with an AD token, workload identity or managed identity, are now ready and selectable in the workspace model catalog and the model picker. Before, nothing ever marked their credential ready, so the catalog reported `credential_not_ready` and the composer showed "Connect a model". The credential is still acquired for each request, so a broken identity fails the turn with the provider's error instead of hiding the models.

A deployment whose only models are on Amazon Bedrock can now run turns: the worker no longer needs an `OPENAI_API_KEY` to set up a Bedrock model. When Opengeni cannot get AWS credentials, the turn fails with "Amazon Bedrock could not get AWS credentials for this deployment (…)" instead of the AWS SDK's bare message.
