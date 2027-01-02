---
"@opengeni/db": patch
"@opengeni/observability": patch
---

Startup and readiness now report permissions of the runtime database role that they missed before. Four that single features need count as degraded: USAGE on `site_host_generation_seq`, EXECUTE on `preference_registry_lock_heads` and `continue_session_waiting_work_v1`, and SELECT, INSERT and UPDATE on `organization_signup_current_use_cases`. Permissions beyond what the release needs are logged and counted in the new gauge `opengeni_runtime_database_unexpected_permissions`. Neither stops a process from starting, also when the database refuses the lookup: that is logged, and the gauge is -1 when nothing else was found. The newest release's upgrade job restores the missing ones and removes some of the extra ones; the rest must be revoked by hand. `docs/migrations-expand-contract.md` says which, and what the report leaves out.
