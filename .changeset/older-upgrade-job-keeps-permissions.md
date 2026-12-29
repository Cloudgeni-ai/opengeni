---
"@opengeni/db": patch
---

**If you bundle `@opengeni/db`, keep its `drizzle` folder: `provisionRoles` now reads it and throws without it on an installed database. Only a scoped host that passes no `targetSchema` and no artifact or host export password gets a warning instead.**

Running an older release's role provisioning on a database that a newer release has upgraded no longer changes Opengeni permissions. It keeps the ones in place, checks that the older release can run with them, and stops before changing anything if it can't. Provisioning also stops if Opengeni is installed but its list of applied migrations is missing, empty or unreadable. In scoped mode without `targetSchema`, it looks the list up; if it isn't found, provisioning an artifact or host export role throws and asks for `targetSchema`.

Upgrade jobs of releases from before this one can't be protected: keep using `helm rollback` rather than installing an older chart with `helm upgrade`, and if an older job has run, run the newest release's upgrade job to restore its permissions.
