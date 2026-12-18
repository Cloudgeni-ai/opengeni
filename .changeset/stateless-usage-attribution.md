---
"@opengeni/api-router": patch
"@opengeni/config": patch
"@opengeni/core": patch
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/documents": patch
"@opengeni/runtime": patch
"@opengeni/sdk": patch
"@opengeni/worker-bundle": patch
---

Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
