---
"@opengeni/orchestrator": minor
"@opengeni/worker-bundle": minor
---

The Postgres orchestrator now repairs work that stopped progressing. Once a minute, one control worker looks for sessions, turns, wake-ups, scheduled tasks and background jobs that are past due, and moves them on through the engine's normal path, so nothing runs twice. Every case is counted in `opengeni_orchestrator_stuck_work_total{kind,action}` and logged with its ids, and the Helm chart adds alerts for repairs, for work that stays stuck and for a checker that stops reporting. Nothing changes with the default Temporal engine. See "Stuck work" in `docs/postgres-orchestrator.md`.
