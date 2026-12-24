---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

An API request in a workspace now runs its reads of a chat, its caller and its running turn in shared read-only transactions, as a turn already does. A tool call that reads a command opens 4 transactions instead of 7. Reading a chat with a running turn no longer opens a savepoint.
