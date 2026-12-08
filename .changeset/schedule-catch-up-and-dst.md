---
"@opengeni/api-router": minor
"@opengeni/core": minor
"@opengeni/db": minor
---

Schedules no longer run a burst after downtime, twice when the clocks go back, or not at all when they go forward.

- Fires missed while Opengeni or Temporal was down give one catch-up run instead of one run per missed fire, whatever the overlap policy. A fire that is processed one period or more after its time runs as the catch-up; every other fire already due by then is merged into it. On-time fires run as before.
- A calendar schedule whose local time occurs twice on the night the clocks go back runs once.
- A calendar schedule whose local time is skipped on the night the clocks go forward runs at the first minute after the skip (02:30 in Europe/Oslo runs at 03:00 on the last Sunday of March). Existing schedules get these fires on their next fire, when the API writes their Temporal spec again.
- Migration `1894_scheduled_task_fire_state` is rolling: a new FORCE-RLS table, no backfill. `@opengeni/core` exports `scheduledTaskLocalMinute`, `scheduledTaskNextCalendarFire` and `scheduledTaskSpringForwardFires`; `@opengeni/db` exports `claimScheduledTaskFire` and `markScheduledTaskTemporalSpecSynced`.
