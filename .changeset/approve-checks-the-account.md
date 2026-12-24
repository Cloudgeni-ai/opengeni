---
"@opengeni/api-router": patch
"@opengeni/contracts": minor
"@opengeni/sdk": minor
---

The SDK's `$approve()` is now only for the connected account in the catalog it was made from. `$catalog()` returns an opaque value per server in `accounts`, and `$approve()` takes an optional `account`, which defaults to the value in the catalog the client last loaded. If a different account is connected in between, nothing is approved and `$approve()` throws `OpenGeniToolReapprovalRequiredError` with `reason: "account_changed"`, so you can ask the person again. Renewing the same sign-in changes nothing, and earlier SDK versions keep working.

When a voice conversation resumes, the recent transcript is now escaped the way typed chat already is.
