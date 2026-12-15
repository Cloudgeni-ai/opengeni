---
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/sdk": minor
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

The Steer route accepts `delivery: "add_or_send"`: the message is added to the running turn, which reads it at its next model step and keeps going without being replaced; its pending approvals and questions stay open. It needs only Send's permission. When nothing is running, or the running turn cannot read it as its own sender's input, it runs as its own turn like a Send that never steers or replaces a wait. `steerMessage` in the SDK takes the new option.

Hosts that authorize sessions themselves now see `session.append` at the `/steer` HTTP gate, as on `/composer-draft/submit`; `session.steer` is still checked for `steer` and `steer_or_send`.
