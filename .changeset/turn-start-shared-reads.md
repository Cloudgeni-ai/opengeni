---
"@opengeni/db": minor
"@opengeni/worker-bundle": patch
---

A turn's preparation starts the reads that need only the claimed turn together, and reads that run under the same scope at the same time share one read-only transaction instead of opening one each. The first model request leaves about a tenth sooner. `@opengeni/db` exports `withSharedReads`; outside it every read keeps its own transaction.
