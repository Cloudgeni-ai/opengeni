---
"@opengeni/runtime": patch
"@opengeni/vaults": patch
---

Agent patches containing complete secret redaction markers now stop before modifying files or running a follow-up command. Retry with only unmasked context. Literal copies of the same markers also conflict.
