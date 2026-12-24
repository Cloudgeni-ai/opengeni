---
"@opengeni/api-router": patch
---

The API's `/metrics` no longer waits for a database connection. It serves the last automation run counts it read and refreshes them in the background, so the API stays observable while its database pool is stuck. `opengeni_automation_runs_refreshed_timestamp_seconds` shows when the counts were read. The chart adds the critical alert `OpenGeniApiDatabaseReadsStalled` for when that happens on every API pod.
