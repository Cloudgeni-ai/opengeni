---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

Saving an automation with a model that only its owner's personal account serves, where its runs can't use that account, is now refused at once with the reason instead of failing on every run. An automation already saved that way is refused before its next run starts, pauses itself and tells its owner once.
