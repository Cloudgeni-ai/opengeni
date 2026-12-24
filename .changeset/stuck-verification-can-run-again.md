---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

A sandbox environment change whose verification stopped without a result, for example because its worker was lost, no longer stays "verifying". It is marked failed with a plain error and can be verified again. A late result from the earlier run can no longer overwrite the new one. Adds migration 2188.
