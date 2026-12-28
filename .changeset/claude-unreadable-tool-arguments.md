---
"@opengeni/runtime": patch
---

When Claude writes tool arguments that are not a JSON object, the tool call is answered with the same error as with other providers and the turn goes on. Until now the whole turn failed.
