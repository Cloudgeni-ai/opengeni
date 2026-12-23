---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

The API and workers use less memory at idle: the Modal, Stripe and SMTP libraries load only when an install uses them.
