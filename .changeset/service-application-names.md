---
"@opengeni/db": minor
"@opengeni/orchestrator": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

PostgreSQL connections are now named after the service that opened them, so `pg_stat_activity`, server logs and pooler statistics tell the API, the control and turn workers and the artifact services apart. `PGAPPNAME` is honoured when set; otherwise `createDb` takes a new `serviceName` option and falls back to the entry script's name. A writing connection's name ends with ` [opengeni-writer-v2]`, the receipt the database checks before trusting it with the current content protocols; migration 2028 accepts that suffix alongside the exact name earlier releases set, so old and new binaries work side by side during a rolling deploy. LISTEN connections are named `<service>:session-list` and `<service>:orchestrator-listen`, and migration runs `<service>:migrate`.
