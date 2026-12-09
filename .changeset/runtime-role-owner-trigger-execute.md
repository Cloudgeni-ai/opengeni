---
"@opengeni/db": patch
---

Migration 1946 and role provisioning revoke the runtime role's and PUBLIC's EXECUTE on owner trigger functions, which no write needs. The few that older readiness still requires keep it for now and refuse to run for temporary relations. Readiness no longer requires EXECUTE on trigger functions. See "Owner routines and the caller's temporary schema" in docs/deployment.md.
