---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Credential profile variables now reach commands on Opengeni compute sandboxes. Before, a command got them only when it also used a secret reference.
