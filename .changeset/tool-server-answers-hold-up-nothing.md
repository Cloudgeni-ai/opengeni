---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/observability": patch
"@opengeni/runtime": patch
"@opengeni/vaults": patch
"@opengeni/worker-bundle": patch
---

Looking for repeated credentials in a tool server's answer, or for saved secrets in a tool result, now lets other work in the same process go on, also when the text is large or repetitive. A credential that a tool server repeats is now also removed from its tool and event type descriptions, from the errors of organization tool servers and connections, and from event subscription errors.
