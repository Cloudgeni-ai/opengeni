---
"@opengeni/contracts": patch
---

Agent turns no longer fail during a deploy that adds a first-party tool or permission. While a rollout ran, an API pod still on the previous version refused a new turn worker's first-party MCP token with `401 credential_invalid` because the token named a tool that pod didn't know yet, and the turn failed. The API now checks the signature as before and drops only the tool names and permissions it doesn't know, which grant or list nothing on that pod. A signed tool list never widens to the default catalog, and a token with no known permission is still refused. This takes effect from the next release that adds tools.
