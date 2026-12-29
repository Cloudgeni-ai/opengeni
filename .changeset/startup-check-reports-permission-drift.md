---
"@opengeni/db": patch
"@opengeni/observability": patch
---

Startup and readiness now report permissions of the runtime database role that they missed before. Four that single features need count as degraded: USAGE on `site_host_generation_seq`, EXECUTE on `preference_registry_lock_heads` and `continue_session_waiting_work_v1`, and SELECT, INSERT and UPDATE on `organization_signup_current_use_cases`. Permissions beyond what the release needs are logged and counted in the new gauge `opengeni_runtime_database_unexpected_permissions`. Neither stops a process from starting. Running the newest release's upgrade job fixes both. The exception is default table privileges when provisioning runs as a different role than the migrations: `docs/migrations-expand-contract.md` has the one-time statement that removes them.
