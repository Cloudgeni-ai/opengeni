---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A late result from an earlier verification of a sandbox environment change can no longer overwrite a newer one. This release also prepares a check that marks a change failed, so it can be verified again, when its verification stopped without a result, for example because its worker was lost. That check starts once a later migration grants the function added in migration 2188.
