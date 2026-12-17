---
"@opengeni/runtime": patch
---

A model request's SDK-prefix context capture is recorded only when its transport does not capture the wire body, so its instructions and tools are no longer stored, collected and stored again on later requests.
