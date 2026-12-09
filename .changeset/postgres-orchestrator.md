---
"@opengeni/config": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/orchestrator": minor
"@opengeni/worker-bundle": minor
"@opengeni/api-router": minor
---

Opengeni can run without Temporal. Set `OPENGENI_ORCHESTRATOR=postgres` to run session loops, turn dispatch, background jobs and scheduled tasks on PostgreSQL. Temporal stays the default, and nothing changes unless you set it.

- `OPENGENI_ORCHESTRATOR` (`temporal` or `postgres`, default `temporal`) picks the engine for new work.
- `OPENGENI_ORCHESTRATOR_DRAIN` (`auto`, `true` or `false`, default `auto`) keeps the other engine running until the work it owns has finished, so you can switch and switch back without stopping chats.
- `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` (default 60000), `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` (default 512), `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` (default 10) and `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (default 3) tune the Postgres engine.
- Temporal settings in `runOpenGeniWorker` and the API are optional when the Postgres engine is selected. Existing options and exports are unchanged.
- Helm (`orchestrator.backend`, `orchestrator.drain`), Terraform (`orchestrator`, `temporal.mode = "none"`) and local development can install Opengeni without a Temporal server.

See `docs/postgres-orchestrator.md` for the design and the switch-over steps.
