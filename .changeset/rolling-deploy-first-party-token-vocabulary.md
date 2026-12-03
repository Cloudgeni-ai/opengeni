---
"@opengeni/contracts": patch
---

Agent turns no longer fail during a deploy that adds a first-party tool or permission. While a rollout runs, a newly started turn worker could be routed to an API pod still on the previous version, which refused the worker's whole first-party MCP token with `401 credential_invalid` because it carried a tool name that pod didn't know yet. The turn then failed its first-party MCP connect. In production this happened in every release from 21 to 30 November that added tools. The API now verifies the signature as before and then drops only the tool names and permissions it doesn't know, which grant or list nothing on that pod. A signed tool list never widens to the default catalog, a token with no known permission is still refused, and minting and session create still reject unknown names.
