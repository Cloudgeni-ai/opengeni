---
"@opengeni/api-router": patch
"@opengeni/events": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

A held `command_read` or `command_wait` rechecks the database every ten seconds instead of every five while live events arrive, and every second again as soon as they stop. An automation's next run that takes over the waiting turn is noticed as it arrives. When a whole sandbox is lost, the finish events of its commands are now published live too, and a command on a Connected Machine is reported finished before its output is released on the machine rather than after.
