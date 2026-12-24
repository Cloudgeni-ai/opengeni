---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

Prompt-cache diagnostics no longer blame a rewritten history when a chat's subscription account changed, and a new metric counts account changes by reason and by whether the prompt cache was still warm.
