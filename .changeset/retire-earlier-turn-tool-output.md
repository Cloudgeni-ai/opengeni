---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

The `earlierTurnToolOutput` workspace setting is retired. Chats always keep every earlier turn's tool output in the model's copy, as before the setting existed. The settings API still accepts `"keep"`, `"clear"` or `null` for the field so no caller breaks, but nothing reads it any more. Its types are marked deprecated, and the `OPENGENI_EARLIER_TURN_TOOL_OUTPUT` deployment variable is no longer read.

The internal exports added with the setting are removed again: `Settings.earlierTurnToolOutput` in `@opengeni/config`, and `getSessionHistoryItemById` and `getSessionFirstRequestToolsRevision` in `@opengeni/db`. They only appeared in canary releases and are not part of the public SDK surface.
