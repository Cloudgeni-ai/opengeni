---
"@opengeni/db": patch
---

Cut database load from two hot paths. A project's chat list with automation runs folded now reads the project's own runs (from a new partial index, `sessions_channel_scheduled_task_idx`, built concurrently) instead of walking every automation's runs. The sandbox reaper no longer locks the lease row of a sleeping box that has nothing left to meter.
