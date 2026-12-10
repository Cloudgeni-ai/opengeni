---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A subscription turn whose leased connection is quarantined by another turn's refusal (for example a 403) now re-places onto another account within its failover bound, as the refused turns do, instead of ending with "lost access". The pre-dispatch fence reports a quarantine as `subscription_core_source_unavailable`; real loss of access stays terminal.
