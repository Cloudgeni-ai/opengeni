---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

A custom API sign-in no longer stores its token endpoint in the credential, only in its `custom_api_app` binding. A release from before custom API sign-in (after a rollback, or an older worker during an update) then cannot try to refresh the Connection without the app's secret, which made the server refuse the refresh and every member sign in again; it now leaves the Connection active until a release that knows the binding refreshes it.
