---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Changing who may use a model subscription account, and turning an account on or off, now writes an audit entry with who did it, the account, the workspace, what it was before and after, and the agent's session when an agent did it.
