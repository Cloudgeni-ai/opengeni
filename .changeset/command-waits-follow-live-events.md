---
"@opengeni/api-router": patch
"@opengeni/events": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

An agent waiting for a command (`command_read`, `command_wait`) no longer makes the API read the database every second. While live events arrive, the wait ends on the command's own finish event and rechecks durable state after one second, then every ten, and at once when the event connection reports a gap; without live events it still checks every second. When a whole sandbox is lost, the finish events of its commands are now published live too, and a command on a Connected Machine is reported finished before its output is released on the machine rather than after.
