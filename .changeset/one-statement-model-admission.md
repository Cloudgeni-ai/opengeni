---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

The checks before each model request wait on the database twice instead of twelve times: the usage limit and the allowance are each read in one statement, and the pending-message reads share one read transaction.
