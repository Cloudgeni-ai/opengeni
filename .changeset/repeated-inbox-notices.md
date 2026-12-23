---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

A notification posted again under a key the person had dismissed now opens again and alerts them when its content changed. An unchanged repeat stays dismissed, and `notify_user` says so (`delivered: false`, `undeliveredReason: "dismissed_unchanged"`) instead of reporting it as delivered. One database rule covers notifications, app notices, approvals, questions, replies and paused goals (migration 2144). An item that opens again also drops an old snooze.
