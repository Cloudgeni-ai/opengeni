---
"@opengeni/core": patch
---

An API from before schedules kept one waiting run, still running during an upgrade or after a rollback, no longer tells a schedule's owner about failed or skipped runs only because runs were replaced, and no longer closes the Slack thread a newer run answers in.
