---
"@opengeni/db": patch
---

Running an older release's role provisioning on a database that a newer release has upgraded no longer changes permissions. It keeps the ones in place, checks that the older release can run with them, and stops before changing anything if it can't. Upgrade jobs of releases from before this one can't be protected: keep using `helm rollback` rather than installing an older chart with `helm upgrade`, and if an older job has run, run the newest release's upgrade job to restore its permissions. Hosts that bundle `@opengeni/db` must keep its `drizzle` folder, because `provisionRoles` now reads it.
