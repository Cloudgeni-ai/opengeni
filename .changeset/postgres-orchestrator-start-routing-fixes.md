---
"@opengeni/orchestrator": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

Postgres orchestrator (`OPENGENI_ORCHESTRATOR`) fixes for workspaces listed to run on it. With the default Temporal engine and no workspace listed, two things change: a start of a background workflow (a session title, a recording, a video, a credential renewal) whose Temporal request hangs fails after 30 seconds and is retried by its caller, and a start that must not run twice first checks the Postgres engine's run history (one indexed query).

- Background commands keep their cloud credentials after their turn while a worker's Postgres engine is still starting. The renewal now starts at once instead of being retried for up to 4 minutes and then removed.
- A workflow start whose Temporal request hangs no longer holds up a workspace move indefinitely. Each start now has 30 seconds to reach its engine and is retried after that.
- A worker whose job lanes or schedules fail to start after its Postgres engine starts no longer refuses its listed workspaces' new work meanwhile.
- A process with `OPENGENI_ORCHESTRATOR_DRAIN=false` no longer starts a listed workspace's work on Temporal or runs its sessions' Temporal turns. It refuses those workspaces' new work and logs an error naming them. If only the cutover marker is left after a rollback, it logs one warning to clear it.
- After a rollback from a Postgres primary, a retried agent publish move is no longer started again on Temporal.
