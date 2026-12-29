---
"@opengeni/api-router": patch
---

The page that approves an Opengeni app or add-in from the browser now sends the account proof that servers with several accounts per browser require (`OPENGENI_MANAGED_AUTH_SESSION_SET_MODE` set to `dual` or `broker`), so the approval is no longer refused. Resetting a password now also ends an app sign-in that finishes while the reset is under way.
