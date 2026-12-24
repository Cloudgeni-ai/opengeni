---
"@opengeni/db": minor
"@opengeni/worker-bundle": patch
---

An agent that is stopped, paused, steered or loses its worker while a tool runs now remembers what it wrote just before that call. The reply's text and reasoning went into its history only with the tools' results, so the next request held the call and its interrupted result without them, although people could read the text in the chat. `replyItemsAroundCall` is new, `registerPendingSessionToolCall` takes the reply's items as `replyItems`, and `updatePendingSessionToolCallReply`, or `earlierCall` of the next registration, stores the ones read after that.
