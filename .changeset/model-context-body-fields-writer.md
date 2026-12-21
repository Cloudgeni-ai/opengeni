---
"@opengeni/db": patch
---

Anthropic model-context snapshots no longer store a second copy of their instructions and tools. The writer stores where the request body holds each field, only when the body parses as a JSON object and the locator reproduces the exact value; hydrated snapshots are unchanged.
