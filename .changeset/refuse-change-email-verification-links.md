---
"@opengeni/api-router": patch
---

Email verification links only verify an address; they never move an account to another one. A verification link carrying any claim Opengeni's own links don't (such as Better Auth's change-email `updateTo`) is refused with a 401, so holding the deployment's auth secret is no longer enough to take over an account.
