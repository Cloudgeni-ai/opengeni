---
"@opengeni/runtime": patch
"@opengeni/events": patch
"@opengeni/api-router": patch
---

A command for a compute sandbox whose host has no room to wake it no longer waits out its start timeout: the host answers at once, and Opengeni wakes the sandbox on a host with room and sends the command again. The event bus request connection now sends request headers with resent deliveries too, and its `RequestReply` gains an optional `resent` flag.

One compute sandbox can no longer end the agent link of every sandbox on its host: the gateway refuses an operation whose fields are out of bounds, such as a malformed header, for that sandbox's session alone, and the host refuses it before forwarding it.
