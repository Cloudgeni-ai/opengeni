---
"@opengeni/db": patch
---

Migration 1968 and role provisioning revoke the runtime role's and PUBLIC's EXECUTE on owner trigger functions, which no write needs; the few that older readiness still requires keep it for now. Every owner SECURITY DEFINER trigger function now refuses to run for a table whose owner lacks the function owner's rights, and the workspace activity revision seed writes only to a data schema. Readiness no longer requires EXECUTE on trigger functions or on that seed. See "Owner routines and the caller's temporary schema" in docs/deployment.md.
