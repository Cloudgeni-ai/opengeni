---
"@opengeni/api-router": minor
"@opengeni/codemode": minor
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/runtime": minor
"@opengeni/worker-bundle": patch
---

An agent is told when a tool ignored an argument it does not have. Unknown arguments used to be dropped without a word, so an agent that asked for another workspace's chats read this workspace's chats as the answer. A `workspaceId` that names another workspace is now refused by a tool that works only in its own; other unknown arguments are named in one line after the result (names only, at most five). Scripts get the same JSON as before and a warning on standard error. `opengeni_mcp_undeclared_argument_calls_total{tool,outcome}` counts them per tool.

`sessions_list` takes a `workspaceId`, like the other session tools, and lists another workspace's chats when the session has full access.

A release that adds an optional argument to a tool no longer costs running chats their prompt cache: they keep the definition they already sent until their next prompt epoch.
