---
"@opengeni/contracts": patch
"@opengeni/db": patch
---

An approval request no longer lists the ID of a chat or workspace that its question already names. When a name couldn't be read, or a chat has no title yet, the ID stays on the card. Where decision cards are on, a call's idempotency key is also left out. Details still shows everything the call sends.
