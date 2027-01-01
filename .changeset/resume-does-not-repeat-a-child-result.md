---
"@opengeni/db": patch
---

Pausing and resuming a child chat that already reported its result no longer sends its parent that result again. New work after Resume still reports once, and a report that failed before the parent took it in is still tried again. Checking whether a waiting chat's wait has ended also stays fast in chats with a long history of turns and child results.
