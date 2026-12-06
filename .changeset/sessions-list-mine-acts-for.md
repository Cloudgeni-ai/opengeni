---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

`sessions_list` with `mineOnly: true` called from an agent's turn now keeps the chats of the person that turn acts for. It compared against the subject the worker signs agent calls with, so it returned no sessions for anyone.
