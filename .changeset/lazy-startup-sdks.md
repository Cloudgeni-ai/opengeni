---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

The Modal, Stripe and SMTP libraries load only when an install uses them, so the API uses less memory where they are not used.
