---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/react": patch
---

Deleting an account on the web now needs a sign-in from the last five minutes. If yours is older, the dialog offers "Sign in again" and brings you back. Deleting in the Opengeni apps works as before. People who sign in with a passkey can now also sign in to the apps, and an app sign-in approved before a password change or passkey removal no longer completes after it.
