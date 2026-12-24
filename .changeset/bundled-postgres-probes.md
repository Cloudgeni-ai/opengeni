---
"@opengeni/deployment": patch
---

In the Helm chart, a busy machine or a long crash recovery no longer gets the bundled PostgreSQL killed by its own liveness probe. The next upgrade restarts the bundled PostgreSQL once to apply this, and Opengeni has a short database interruption while it does; external databases are not affected.
