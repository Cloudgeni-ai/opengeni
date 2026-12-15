---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/db": minor
"@opengeni/core": minor
"@opengeni/api-router": minor
---

Organizations can count usage that spends no Opengeni credits (their people's own model plans and keys, and models the deployment pays for where credits aren't billed) toward the per-person limit for Personal workspaces, at list price, with `personalWorkspaceUnbilledUsage: "list_price"` in the organization's privacy settings. It is off by default. Usage reads report the rule in effect as `unbilledUsage`, and the console's budget form keeps a budget's own `unbilledUsage` when saving.
