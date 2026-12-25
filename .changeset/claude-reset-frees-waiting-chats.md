---
"@opengeni/db": patch
"@opengeni/subscriptions": patch
---

Chats that wait for a Claude limit start at once after someone uses a limit reset. Claude's usage answer after a full reset leaves out the five-hour limit, so Opengeni kept the old full reading and held the model back until the old reset time. The reset itself is now recorded: the limits it cleared no longer hold anything back, and an older usage answer that arrives late cannot bring them back.
