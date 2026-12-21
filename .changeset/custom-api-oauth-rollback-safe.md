---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

A custom API sign-in keeps its token endpoint only in its `custom_api_app` binding; the credential stores the non-URL `opengeni:custom-api-app` instead, and the binding is matched against the credential alone. A release from before custom API sign-in (after a rollback, or an older worker during an update) then cannot try to refresh the Connection without the app's secret, which made the server refuse the refresh and every member sign in again, nor send the refresh token to a token endpoint written into the Connection's metadata; it leaves the Connection active until a release that knows the binding refreshes it. A new sign-in no longer carries a client ID or token endpoint over from the Connection's metadata.
