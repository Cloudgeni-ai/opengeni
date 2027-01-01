---
"@opengeni/db": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

A child chat that was woken from `wait_for_input`, for example by a command's result, now reports its answer to its parent as soon as its turn ends. Before, the parent heard only after the child's credential cleanup, workspace capture and snapshot, which can take minutes.
