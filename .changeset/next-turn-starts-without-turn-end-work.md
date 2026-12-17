---
"@opengeni/db": patch
"@opengeni/orchestrator": patch
"@opengeni/worker-bundle": patch
---

An agent's next turn no longer waits for the previous turn's workspace snapshot when it can start at once, a goal's next turn no longer waits for the turn-end workspace capture, and a child's result reaches its parent before the child's own turn-end capture. The capture checks for new work more cheaply, keeps its review revision when the next turn must still wait, and a past-deadline wait that a later turn already answered no longer makes it check repeatedly. On the Postgres engine, looking up a workflow's latest run reads one row per queue instead of every run it kept.
