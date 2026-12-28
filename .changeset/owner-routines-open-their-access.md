---
"@opengeni/core": patch
"@opengeni/db": patch
---

On databases whose owner does not bypass row security, several actions refused or left something out: creating a shared workspace, forking a chat with an environment from another workspace, starting a private chat from a private chat, attaching a personal environment to a message, schedules that use a personal or organization environment from another workspace, proposing a company profile, finding the workspace of a connected vault's connection, indexing a personal document and opening its original file, pausing somebody else's private schedule, a chat's archived preferences, and a person's share of usage that spends no credits. They now work as they do where the owner has BYPASSRLS (migrations 2141 and 2142). A fork no longer keeps a reference to another person's personal environment that is kept in another workspace. The result of a child chat that ends after its person was suspended or offboarded is now delivered in their private chat there too. A message that such a person had waiting, or a goal in their private chat, never starts, whoever owns the database: an earlier release could leave one behind. Otherwise databases whose owner has BYPASSRLS were not affected. Starting a fork on an environment now also checks in the database that the person may use it.

When a turn still works for somebody who has left the workspace, a refused call now says that they no longer have access and that somebody who has must send a message in the chat to continue. Such a turn can't start a child chat in their name.
