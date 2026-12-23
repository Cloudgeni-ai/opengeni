---
"@opengeni/api-router": patch
"@opengeni/runtime": patch
---

A held `command_read` or `command_wait` relies on the finish event: it rechecks the database a second after it starts, when the event bus recovers from a gap and then every five seconds, instead of every second. A finished command still ends the wait at once.
