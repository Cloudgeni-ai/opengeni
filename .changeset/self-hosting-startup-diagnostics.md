---
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/observability": patch
---

A self-hosted Opengeni now says why it does not start. When a wrong setting stops the API, its last log line names the setting (never its value). While PostgreSQL or Temporal cannot be reached, each retry line carries the error class and code. While NATS cannot be reached, a line says so every 15 seconds; before, the process waited without a word. A process that stays unready because the database permissions do not match its version logs which findings keep it unready, and the structured log keeps the finding fields the grant alert refers to.

In the Helm chart, a busy machine or a long crash recovery no longer gets the bundled PostgreSQL killed by its own liveness probe. The next upgrade restarts the bundled PostgreSQL once to apply this, and Opengeni has a short database interruption while it does; external databases are not affected. The smoke test says how long a chat was still running when it gives up. The self-hosting guide now covers the backup to take before an upgrade, when to stop Opengeni for one, when a rollback needs that backup, and what to do after an interrupted upgrade.
