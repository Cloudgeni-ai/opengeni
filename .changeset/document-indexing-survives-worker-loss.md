---
"@opengeni/core": patch
"@opengeni/documents": patch
"@opengeni/worker-bundle": patch
---

A document whose worker stopped while reading it is read again within minutes. Before, it stayed queued for good and could not be retried. After three lost reads it is marked failed, so a person can retry it.
