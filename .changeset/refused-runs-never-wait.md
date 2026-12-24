---
"@opengeni/db": patch
---

Two events that arrive at the same time from different sources no longer deadlock when one refuses a run of an automation (reason `duplicate_agent_run`) that the other is marking as API use for the first time. Before, PostgreSQL rolled one of them back and its sender got an error. A delivery now records the runs it refused last, and never waits to do so: if another transaction holds the automation, a later delivery in the streak records the skipped run, if there is one.

If you run your own dispatcher and `claimEventTriggerDispatch` returns `taskHeld`, try that automation again soon: nothing was written, and no hint announces when it is free.
