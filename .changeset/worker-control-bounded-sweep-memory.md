---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/observability": patch
"@opengeni/core": patch
"@opengeni/config": patch
---

The sandbox lease sweep's interaction-idle gauge now groups warm leases in one linear pass and reads each workspace in pages of at most 1,000 leases, so its memory and statement size no longer grow with a workspace's warm-lease count. Compute control answers larger than 64 MiB fail with a clear `response_too_large` error instead of being read whole. A memory spike logged for a multi-step worker activity now names the step that was running.
