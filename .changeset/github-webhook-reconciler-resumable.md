---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/github": patch
"@opengeni/observability": patch
---

Failed GitHub App webhook deliveries are redelivered again on busy Apps. The reconciler used to read up to three days of delivery attempts in one pass and start over when any page timed out, so on an App with tens of thousands of deliveries a day no pass finished. It now saves its place after each page, reads for a bounded time per pass and continues on the next one, and later passes read only what is new. Migration 2008 adds the scan position and a small per-delivery table. A failed pass now logs which step failed, the error kind and HTTP status, and stores the step in its last error.
