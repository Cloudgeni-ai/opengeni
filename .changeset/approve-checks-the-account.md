---
"@opengeni/api-router": patch
"@opengeni/contracts": minor
"@opengeni/sdk": minor
---

The SDK's `$approve()` can now keep an approval to the account the person was shown. `$catalog()` returns an opaque value per server in `accounts`, for the account connected to that server. Pass the value from the catalog you showed as `account` to `$approve()`; without it, the catalog the client last loaded is used. If a different account is connected in between, nothing is approved and `$approve()` throws `OpenGeniToolReapprovalRequiredError` with `reason: "account_changed"`, so you can ask the person again. Renewing the same sign-in keeps the value. For tools that choose their account while running, the value doesn't change. Existing calls and earlier SDK versions keep working.

When a voice conversation resumes, the recent transcript is now escaped and shortened the way typed chat already is.
