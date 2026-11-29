---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A turn no longer fails when, during a rolling deploy, an older worker picks up work whose saved data names something only the newer release knows (a new tool, kind or field). The worker leaves the work for one that can read it, and the session retries for up to 30 minutes before recording a failure. Admission failures that are not retried now record the underlying error's class, and every pre-claim failure is logged with its classification.
