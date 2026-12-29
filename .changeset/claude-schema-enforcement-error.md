---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

A Claude structured output that never matched its schema (`stop_reason: "schema_enforcement_failed"`) now fails with its own error, `anthropic_schema_enforcement_failed` on a turn and `502 schema_enforcement_failed` on a single model call, instead of the generic "Claude response did not finish". Requests are unchanged. The docs also describe the data retention that Claude Opus 5.6 needs on Anthropic API keys.
