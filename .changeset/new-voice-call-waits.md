---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

A new voice call no longer starts by answering the end of an old call. Lines from an earlier call are given only when it ended in the last five minutes and nothing has come after it in the chat, and as a call that is over. A dropped connection continues its own call as before.
