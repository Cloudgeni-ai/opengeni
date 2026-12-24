---
"@opengeni/react": patch
"@opengeni/react-native": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
---

An action waiting for approval no longer asks the provider for access its account has been given since: not after a reload, and not when a failed approval is tried again.

When someone says no on the provider's page, the card now says that the access was not given, instead of only that the request could not be completed. A permission left unticked there is named, and signing in as another account names the one to choose.

A finished sign-in names the account (its email address), not the address of its service.
