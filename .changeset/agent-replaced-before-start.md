---
"@opengeni/runtime": patch
---

A command or file transfer whose machine agent reconnected on a new connection after it was admitted, before it was sent, is now reported as the agent replacement it is rather than as a changed route or policy. The command is admitted again to the new connection, a setup file write is retried in place, and sandbox setup retries other steps as an agent liveness failure instead of failing the turn. A transfer whose agent reconnected after its begin says its outcome is unknown.
