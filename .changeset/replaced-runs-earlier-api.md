---
"@opengeni/core": patch
---

An API from before schedules kept one waiting run, still running during an upgrade or after a rollback, no longer reports replaced runs as failed or skipped, and no longer closes the Slack thread a newer run answers in.
