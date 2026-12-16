---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A calendar scheduled task runs once on the night the clocks change, also where Temporal fires it a second time at another local time. Temporal fires a 01:30 Europe/Oslo schedule again at 02:30 summer time on the night the clocks go back, and on Lord Howe Island fires 02:15 at both 02:30 and 02:45 on the night they go forward; the second fire now merges into the run that already happened. Fires at the schedule's own time run as before, and a fire of a schedule's earlier time that is processed after an edit moved it does not take the edited time's run.
