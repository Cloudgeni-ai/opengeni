---
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

When the sandbox a turn starts in the background fails to start, the worker now logs why with a bounded code and counts it in `opengeni_sandbox_early_start_misses_total`. The turn goes on as before.
