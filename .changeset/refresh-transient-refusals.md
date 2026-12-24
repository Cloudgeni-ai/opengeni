---
"@opengeni/db": patch
---

A provider that is briefly busy, or a wrong or expired secret of the deployment's own OAuth client, no longer signs connected accounts out during a token refresh. The refresh is tried again on the next use. Automatically connected accounts are also no longer ended by a failure on Opengeni's side to sign their renewal.
