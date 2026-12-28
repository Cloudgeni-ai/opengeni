---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

A notification posted again under a key the person had dismissed now opens again and alerts them when its content changed. An unchanged repeat stays dismissed, and `notify_user` says so (`delivered: false`, `undeliveredReason: "dismissed_unchanged"`) instead of reporting it as delivered. A schedule's note that is filed at once under a newer run's note is reported as not delivered too (`newer_run_posted`). Opengeni's own notice of a chat waiting for capacity comes back only for a new reason, not when only the expected time moved. One database rule covers notifications, app notices, approvals, questions, replies and paused goals (migration 2144). An item that opens again also drops an old snooze.
