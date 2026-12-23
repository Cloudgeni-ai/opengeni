---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

Saving an automation with a model that only its owner's personal account serves, where its runs can't use that account, is now refused at once with the reason instead of failing on every run.
