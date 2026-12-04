---
"@opengeni/runtime": patch
"@opengeni/events": patch
---

A command for a compute sandbox whose host has no room to wake it no longer waits out its start timeout: the host answers at once, and Opengeni wakes the sandbox on a host with room and sends the command again. The event bus request connection now sends request headers with resent deliveries too, and its `RequestReply` gains an optional `resent` flag.
