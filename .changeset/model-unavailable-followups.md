---
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/runtime": patch
---

A direct workspace model connection whose key changed or whose connection was replaced now refuses the turn as `model_unavailable` with its failure origin, as a deleted connection already does. MCP's own "Version negotiation probe timed out" error counts as an unreachable server, so a tool call to a server that hangs on its first contact answers 503 `tool_server_unreachable` instead of 500. The session banner treats the `model_unavailable` code as an unavailable model: it points at the model picker instead of Retry, and offers Reconnect when the customer's own connection is the cause. Coded monthly agent run and token limits read as sentences, with the recorded limit behind Details. Uncoded failures keep their current presentation. A session's `failureDiagnostics` now includes the failure origin, so the banner offers the same action when a failed chat is reopened.
