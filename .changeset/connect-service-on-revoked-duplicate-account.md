---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

Connecting a service on a provider account no longer finishes without saving anything. Reconnecting a service whose account row was revoked as a duplicate of an account another live row now holds continues on that live row: the account is updated, the service is bound to it and the attempt completes, instead of colliding with the live row. A provider sign-in callback that claimed a connect attempt and then fails now ends that attempt failed with the reason and logs it, instead of redirecting as if it had finished while leaving the attempt waiting.
