# `@opengeni/orchestrator`

Opengeni's PostgreSQL orchestrator engine. It runs Opengeni's session
workflows, turns, background jobs and scheduled tasks on PostgreSQL, next to or
instead of Temporal. `@opengeni/worker-bundle` and `@opengeni/api-router` define
the workflows on top of it; most applications never import it directly.

- `@opengeni/orchestrator`: the session engine (fenced session leases, turn
  dispatch, wake-ups, signals, cutover and drain checks).
- `@opengeni/orchestrator/jobs`: background workflows as DBOS Transact workflows of steps.
- `@opengeni/orchestrator/schedules`: scheduled tasks with Temporal Schedule
  semantics, and their handover between the two engines.

The design, invariants and operations guide is `docs/postgres-orchestrator.md`
in the Opengeni repository.
