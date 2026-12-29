---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/runtime": patch
"@opengeni/sdk": patch
---

Viewing a very large commit now answers in seconds instead of minutes or an error. It shows what fits: files whose lines are left out are marked `truncated`, and the new optional `filesTruncated` says the commit changed more files than are listed. Closing the view stops Git in the sandbox.
