---
"@opengeni/db": patch
---

Migration 1989 (rolling) revokes the EXECUTE grants migration 1968 kept for PUBLIC and the application roles on owner trigger functions, and on `opengeni_private.ensure_workspace_session_activity_revision`. Role provisioning no longer grants them. The strict runtime posture check rejects runtime or PUBLIC EXECUTE on an owner trigger function, and running processes report it as degraded. Readiness no longer accepts a plain `search_path=pg_catalog` for owner routines (only `pg_catalog, pg_temp`), and the maintenance-probe routines must pin `pg_catalog, <data schema>, pg_temp`. `RUNTIME_TRIGGER_EXECUTE_PENDING_REVOKE` is removed.
