---
"@opengeni/worker-bundle": patch
"@opengeni/db": patch
---

A drain that leaves an idle sandbox running now says why. Each such pass logs `sandbox reaper: drain skipped` with a fixed `reason` and counts `opengeni_sandbox_drain_skipped_total` by backend and reason. When open requests block the save, the log also names them (up to eight ids) and says whether it waits for a supervised command or for open requests. Before, the drain returned `skipped` with no log, so a box waiting on a request left by a crashed API or worker looked idle until its provider deadline.
