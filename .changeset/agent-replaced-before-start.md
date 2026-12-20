---
"@opengeni/runtime": patch
---

A command or file transfer whose machine agent reconnected on a new connection after it was admitted, before it was sent, is now reported as the agent replacement it is rather than as a changed route or policy. The command is admitted again to the new connection, and sandbox setup retries it as an agent liveness failure instead of failing the turn.
