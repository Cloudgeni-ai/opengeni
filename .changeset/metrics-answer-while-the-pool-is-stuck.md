---
"@opengeni/api-router": patch
---

The API's `/metrics` no longer waits for a database connection. It serves the last automation run counts it read and refreshes them in the background, so the API stays observable while its database pool is stuck. `opengeni_automation_runs_refreshed_timestamp_seconds` shows when the counts were read. The chart adds the critical alert `OpenGeniApiDatabaseReadsStalled` for when requests on every API pod wait and none gets a connection within 10 seconds. If you alert on failed scrapes without the chart's rules, add the same condition (Prometheus 3 stores the 10-second bucket as `le="10.0"`): a stuck pool no longer makes the scrape fail.

The chart's `OpenGeniUsageAllowanceFoldSlow` alert and the slow-turn counts on the turn startup dashboard now also work on Prometheus 3. Their bucket selectors matched nothing there, so the alert could not fire and the counts were empty.
