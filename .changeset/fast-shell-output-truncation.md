---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Large shell outputs are truncated faster on compute sandboxes, Connected Machines, Modal and durable Docker and local shells. Set `OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION=1` to switch back to the previous implementation.

Compute and Connected Machine file reads wait for each chunk before checking access for the next one, restoring the original timing of permission checks.
