---
"@opengeni/api-router": patch
---

Signed-out `request-password-reset` and `send-verification-email` no longer reveal through their response time whether an account exists. They answer as for an address without an account, before the account is looked up, and the lookup and send run in the background after the answer, so a slow or failing email provider no longer shows either. Status codes, bodies, rate limits and the signed-in resend's coded errors are unchanged; only with 1,000 such sends already running in one API process does a request get 503 `EMAIL_REQUESTS_BUSY` with `Retry-After`, decided before the lookup. Background sends are counted in `opengeni_managed_auth_deferred_email_requests_total{endpoint,outcome}`, failures log a warning with the endpoint and error class only, and shutdown waits for sends in flight with what is left of the HTTP drain budget.
