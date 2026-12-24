---
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/worker-bundle": patch
---

An approved tool call is never started twice. When the worker stopped while an approved call ran, or while a call ran with the person's answer to its server's question, the next attempt ran the same call again. Its start is now recorded first (`startPausedToolCall`, migration 2154), and a call that was started and left no result tells the agent that its outcome is unknown, as for any other call cut off while it ran. A connector action whose record shows that it never began still runs, once. An answer to one question of a server is no longer used for its next question. `prepareAgentToolInvocation` in `@opengeni/runtime` finds a tool without running it.
