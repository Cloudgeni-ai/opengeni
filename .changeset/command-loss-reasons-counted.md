---
"@opengeni/worker-bundle": patch
---

`opengeni_connected_background_command_lost_total` now counts background commands lost because their machine's connection was replaced, stopped or revoked under `op_connection_replaced`, `op_connection_stopped` and `op_enrollment_revoked` instead of `other`. When a command is lost is unchanged.
