# @opengeni/orchestrator

## 6.61.1

### Patch Changes

- Updated dependencies [e4c9e6f]
  - @opengeni/db@6.61.1
  - @opengeni/config@6.61.1
  - @opengeni/contracts@6.61.1
  - @opengeni/observability@6.61.1

## 6.61.0

### Patch Changes

- Updated dependencies [ec86ecf]
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [03ad2ad]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [b4ecf03]
- Updated dependencies [6058c5a]
- Updated dependencies [9327051]
- Updated dependencies [e0a076c]
- Updated dependencies [afce87f]
- Updated dependencies [c8e46bb]
- Updated dependencies [f7df82d]
- Updated dependencies [1c5b98f]
- Updated dependencies [6796821]
- Updated dependencies [d8cff18]
  - @opengeni/db@6.61.0
  - @opengeni/contracts@6.61.0
  - @opengeni/config@6.61.0
  - @opengeni/observability@6.61.0

## 6.60.0

### Patch Changes

- Updated dependencies [cb0301b]
- Updated dependencies [2d6de27]
- Updated dependencies [fce46ac]
- Updated dependencies [9e517c7]
- Updated dependencies [2d6cc67]
- Updated dependencies [14ef71d]
- Updated dependencies [e8e86af]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/db@6.60.0
  - @opengeni/config@6.60.0
  - @opengeni/observability@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/config@6.59.1
- @opengeni/contracts@6.59.1
- @opengeni/db@6.59.1
- @opengeni/observability@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
- Updated dependencies [12343f7]
- Updated dependencies [c236bc7]
- Updated dependencies [d8f8390]
  - @opengeni/contracts@6.59.0
  - @opengeni/db@6.59.0
  - @opengeni/config@6.59.0
  - @opengeni/observability@6.59.0

## 6.58.0

### Patch Changes

- 340e61e: Every session event writer now takes its next sequence from the session's event cursor and no longer writes the old `sessions.last_sequence` projection itself. Writers that only appended events stop issuing a separate update of the wide session row, and raw event appends never touch it. The orchestrator's Temporal migration sweep reads a session's activity from its event cursor, like the session lists. This is the expand step for removing the per-event session row write; the event cursor trigger still keeps the projection for the previous release until the follow-up contract migration drops it.
- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [6309d81]
- Updated dependencies [412fd9f]
- Updated dependencies [4a00a0b]
- Updated dependencies [340e61e]
- Updated dependencies [d87cd55]
- Updated dependencies [4a00a0b]
- Updated dependencies [7dcc7cc]
- Updated dependencies [c762352]
  - @opengeni/contracts@6.58.0
  - @opengeni/db@6.58.0
  - @opengeni/config@6.58.0
  - @opengeni/observability@6.58.0

## 6.57.0

### Minor Changes

- f1a565d: The Postgres orchestrator now repairs work that stopped progressing. Once a minute, one control worker looks for sessions, turns, wake-ups, scheduled tasks and background jobs that are past due, and moves them on through the engine's normal path, so nothing runs twice. Every case is counted in `opengeni_orchestrator_stuck_work_total{kind,action}` and logged with its ids, and the Helm chart adds alerts for repairs, for work that stays stuck and for a checker that stops reporting. Nothing changes with the default Temporal engine. See "Stuck work" in `docs/postgres-orchestrator.md`.
- f1a565d: Opengeni can run without Temporal. Set `OPENGENI_ORCHESTRATOR=postgres` to run session loops, turn dispatch, background jobs and scheduled tasks on PostgreSQL. Temporal stays the default, and nothing changes unless you set it.

  - `OPENGENI_ORCHESTRATOR` (`temporal` or `postgres`, default `temporal`) picks the engine for new work.
  - `OPENGENI_ORCHESTRATOR_DRAIN` (`auto`, `true` or `false`, default `auto`) keeps the other engine running until the work it owns has finished, so you can switch and switch back without stopping chats.
  - `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` (default 60000), `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` (default 512), `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` (default 10) and `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (default 3) tune the Postgres engine.
  - Temporal settings in `runOpenGeniWorker` and the API are optional when the Postgres engine is selected. Existing options and exports are unchanged.
  - Helm (`orchestrator.backend`, `orchestrator.drain`), Terraform (`orchestrator`, `temporal.mode = "none"`) and local development can install Opengeni without a Temporal server.

  See `docs/postgres-orchestrator.md` for the design and the switch-over steps.

### Patch Changes

- 1dad585: An agent's next turn no longer waits for the previous turn's workspace snapshot when it can start at once, a goal's next turn no longer waits for the turn-end workspace capture, and a child's result reaches its parent before the child's own turn-end capture. The capture checks for new work more cheaply, keeps its review revision when the next turn must still wait, and a past-deadline wait that a later turn already answered no longer makes it check repeatedly. On the Postgres engine, looking up a workflow's latest run reads one row per queue instead of every run it kept.
- 86641c3: Postgres orchestrator (`OPENGENI_ORCHESTRATOR`) fixes for workspaces listed to run on it. With the default Temporal engine and no workspace listed, one thing changes: a start of a background workflow (a session title, a recording, a video, a credential renewal) whose Temporal request hangs now fails after 30 seconds and is retried by its caller.

  - Background commands keep their cloud credentials after their turn while a worker's Postgres engine is still starting. The renewal now starts at once instead of being retried for up to 4 minutes and then removed.
  - A workflow start whose Temporal request hangs no longer holds up a workspace move indefinitely. Each start now has 30 seconds to reach its engine and is retried after that.
  - A worker whose job lanes or schedules fail to start after its Postgres engine starts no longer refuses its listed workspaces' new work meanwhile.
  - A process with `OPENGENI_ORCHESTRATOR_DRAIN=false` no longer starts a listed workspace's work on Temporal or runs its sessions' Temporal turns. It refuses those workspaces' new work and logs an error naming them. If only the cutover marker is left after a rollback, it logs one warning to clear it.
  - After a rollback from a Postgres primary, a retried agent publish move is no longer started again on Temporal.

- 5a9ca36: PostgreSQL connections are now named after the service that opened them, so `pg_stat_activity`, server logs and pooler statistics tell the API, the control and turn workers and the artifact services apart. `PGAPPNAME` is honoured when set; otherwise `createDb` takes a new `serviceName` option and falls back to the entry script's name. A writing connection's name ends with ` [opengeni-writer-v2]`, the receipt the database checks before trusting it with the current content protocols; migration 2028 accepts that suffix alongside the exact name earlier releases set, so old and new binaries work side by side during a rolling deploy. LISTEN connections are named `<service>:session-list` and `<service>:orchestrator-listen`, and migration runs `<service>:migrate`.
- e4f01dd: Keep worker connections available for turn cancellation within the existing exit deadline. Report incomplete drains and count confirmed lost dispatches across recovery paths.
- Updated dependencies [477c90a]
- Updated dependencies [7c35d1a]
- Updated dependencies [425c5e6]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [e8e5cdf]
- Updated dependencies [46a15d5]
- Updated dependencies [ee2dcc8]
- Updated dependencies [dcdcf5f]
- Updated dependencies [e87bcbe]
- Updated dependencies [f7f24ea]
- Updated dependencies [ab4a1b0]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [be2aba5]
- Updated dependencies [944b52e]
- Updated dependencies [f20b4c3]
- Updated dependencies [510bd9d]
- Updated dependencies [339ca1b]
- Updated dependencies [efb1c6d]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [3535671]
- Updated dependencies [0f733ad]
- Updated dependencies [14c55da]
- Updated dependencies [e8af5f1]
- Updated dependencies [0d06d3a]
- Updated dependencies [a060fad]
- Updated dependencies [c763a5a]
- Updated dependencies [ff3612e]
- Updated dependencies [7667aa9]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [1baa3af]
- Updated dependencies [1dad585]
- Updated dependencies [e083f49]
- Updated dependencies [308f03b]
- Updated dependencies [e81a028]
- Updated dependencies [1f3dab6]
- Updated dependencies [075253a]
- Updated dependencies [65b1206]
- Updated dependencies [3ea9228]
- Updated dependencies [f1a565d]
- Updated dependencies [7975545]
- Updated dependencies [408194d]
- Updated dependencies [ee9a6ad]
- Updated dependencies [9d28b33]
- Updated dependencies [bfb4eda]
- Updated dependencies [cb38486]
- Updated dependencies [f1a565d]
- Updated dependencies [2f7edd6]
- Updated dependencies [66bff87]
- Updated dependencies [d4f4399]
- Updated dependencies [13eec89]
- Updated dependencies [0aad95c]
- Updated dependencies [af0973d]
- Updated dependencies [ae5cf6f]
- Updated dependencies [d60a05b]
- Updated dependencies [f1a565d]
- Updated dependencies [f1a565d]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [5a9ca36]
- Updated dependencies [c6b3abd]
- Updated dependencies [45872f5]
- Updated dependencies [f1a565d]
- Updated dependencies [1d17a4b]
- Updated dependencies [1124a3d]
- Updated dependencies [4e641c5]
- Updated dependencies [4f2c135]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [e8e5cdf]
- Updated dependencies [3c656f1]
- Updated dependencies [3c2168e]
- Updated dependencies [9376e20]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [cda6306]
- Updated dependencies [a131ac3]
- Updated dependencies [7a5d1be]
- Updated dependencies [f114c1e]
  - @opengeni/db@6.57.0
  - @opengeni/contracts@6.57.0
  - @opengeni/observability@6.57.0
  - @opengeni/config@6.57.0
