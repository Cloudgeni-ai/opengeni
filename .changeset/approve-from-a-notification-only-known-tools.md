---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/desktop": patch
"@opengeni/sdk": patch
"@opengeni/core": patch
"@opengeni/react": patch
"@opengeni/api-router": patch
---

A notification offers Approve only for an action that is known to reach nobody, spend nothing and remove nothing: reading, drafts, labels, an event without guests, and app actions that arrange the person's own chats, workspaces and subscriptions. Everything else, including any tool Opengeni doesn't know, opens the chat, where the full card shows what it does. Before, a tool whose name said nothing about people could be approved from the lock screen, whatever it did. The inbox and the chat are unchanged.

If your product calls `approvableUnseen` for notifications of its own: it now returns `false` for every tool Opengeni doesn't know, including your own tools. Leave out Approve there and open the approval's card instead.
