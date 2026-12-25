---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

When the vault someone chose for new secrets can't take a save, the agent is told that a secret for the whole workspace can go to the workspace instead. The `secrets` Skill and the `secret_save` tool now say that Only me saves go to the chosen vault and that a task's vault is throwaway.
