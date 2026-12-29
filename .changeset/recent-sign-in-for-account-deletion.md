---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/react": patch
---

Deleting an account on the web now needs a sign-in from the last five minutes. If yours is older, the dialog offers "Sign in again" and brings you back. Deleting in the Opengeni apps works as before. People who sign in with a passkey can now also sign in to the apps, and an approved app sign-in no longer completes after a password change or reset, a passkey removal, or signing out of the browser that approved it.

API callers with a web session older than five minutes get a 403 with details code `SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED` from `POST /v1/me/account-deletion`: sign in again and repeat the request. See the [exception log](https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/design/api-compatibility-policy.md#exception-log).
