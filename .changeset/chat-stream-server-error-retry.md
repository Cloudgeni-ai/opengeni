---
"@opengeni/runtime": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

When a provider that speaks the Chat Completions API starts an answer and then sends a server error inside it, the turn now retries by itself within the existing limit, as it already did for the Responses API.
