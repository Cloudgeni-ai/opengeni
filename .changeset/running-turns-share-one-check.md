---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Running agents cost less processor time while they work. Each turn used to report to the workflow engine every 3 seconds so that a Stop or Steer whose live announcement was lost would still arrive, and to look for a waiting Steer on its own every 10 seconds. Turn workers now make one small read per workspace every 3 seconds for all their running turns, and a turn reports every 15 seconds while that read and its live events work. A Stop or Steer reaches the turn as soon as before, and a turn whose worker died is found after the same 2 minutes.
