---
"@opengeni/db": patch
"@opengeni/subscriptions": patch
"@opengeni/worker-bundle": patch
---

The pooled weekly limit forecast on the Models page follows a burst of usage: its next twelve hours use the pool's recent pace instead of the same hours last week, while one busy hour doesn't change the rest of the week. The control worker reads the same forecast every ten minutes and tells the people who can add an account, once per refill period in their inbox, when a pool of Claude or ChatGPT accounts will run out within six hours and well before capacity returns. The notice changes in place, says when the pool has run out, and closes by itself.

The database runtime role gets the notice's two routines with a grant migration one release later (migration 2111 adds them); until then nobody is told.
