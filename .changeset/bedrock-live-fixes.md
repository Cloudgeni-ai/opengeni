---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

Fixes from testing Amazon Bedrock live. A new chat, schedule or worker that names no reasoning effort now gets the deployment effort fitted to its model, so Claude Sonnet 4.6 no longer fails with the default `xhigh`. On Bedrock's Chat Completions route (Amazon Ergo), tools beyond Bedrock's strict-tool limits (20 strict tools, 16 union-typed parameters) are sent non-strict, so agent turns no longer fail with HTTP 400. A Bedrock refusal or rejected AWS credentials now names Amazon Bedrock instead of a connected Claude account. A system inference-profile ARN for the EU profile keeps its EU residency.
