---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A turn's start writes its progress receipts together, and reads its accepted policy and stored prompt epoch without another fenced transaction.
