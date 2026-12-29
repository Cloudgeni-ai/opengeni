---
"@opengeni/core": patch
"@opengeni/observability": patch
"@opengeni/runtime": patch
"@opengeni/vaults": patch
"@opengeni/worker-bundle": patch
---

Looking for repeated credentials in a tool server's answer, or for saved secrets in a tool result, no longer holds up other work in the same process, however large or repetitive the text is. A credential that a tool server repeats is now also removed from its tool descriptions, from the errors of organization tool servers and connections, and from event subscription errors.
