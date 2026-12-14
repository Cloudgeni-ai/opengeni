---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/observability": patch
"@opengeni/core": patch
"@opengeni/config": patch
---

The sandbox lease sweep's interaction-idle gauge now groups warm leases in one linear pass and reads each workspace in pages of at most 1,000 leases, so its memory and statement size no longer grow with a workspace's warm-lease count. Reading an existing command's output (the sweep's Connected Machine output replay, owned-command refresh and terminal replay) now stores it in bounded batches and pauses the runner while each batch is stored, instead of holding all retained output in memory, and a foreground command no longer keeps a second decoded copy of its output that nothing reads. Compute control answers larger than 64 MiB fail with a clear `response_too_large` error instead of being read whole, and error answers are read only up to 64 KiB. A memory spike logged for a multi-step worker activity now names the step that was running.
