---
"@opengeni/react": patch
"@opengeni/db": patch
---

An action waiting for approval no longer asks the provider for access its account has been given since: not after a reload, and not when a failed approval is tried again.

When someone says no on the provider's page, the card now says that the access was not given, instead of only that the request could not be completed.
