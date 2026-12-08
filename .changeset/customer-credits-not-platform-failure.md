---
"@opengeni/observability": patch
"@opengeni/runtime": patch
---

A customer's Claude account out of credits no longer counts as a platform model-call failure. Claude refuses an account with no credits left, or at the API usage limit its owner set, with HTTP 400 `invalid_request_error`; model-call attribution read any 400 as our own malformed request, so every capacity-wait recheck of an organization whose keys were all out of credits was counted as `failure_origin="platform"` and kept `OpenGeniModelCallFailureRatioHigh` firing until someone topped up. A 400 is now classified from a bounded clone of its body, like a 404: that exact wording is the closed provider-account refusal `credits_exhausted` (`customer_provider` on customer-managed providers, still `platform` on the deployment's own account), and such a refusal is no longer counted as an invalid request either.
