---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A chat no longer stops when automatic account switching picks a Claude account whose plan does not include the chat's model. That account rests for the model and the same answer goes on with another one. When none of the accounts has the model, the chat says so instead of failing with Claude's own error.
