---
"@opengeni/db": patch
---

Anthropic model-context snapshots no longer store a second copy of their instructions and tools. The writer stores where the request body holds each field, and only when that reproduces the exact value; hydrated snapshots are unchanged.
