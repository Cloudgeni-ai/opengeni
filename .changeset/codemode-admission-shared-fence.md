---
"@opengeni/db": patch
---

Codemode submit, claim, execution start and approval transitions take a read-only admission fence: the session, turn and attempt rows FOR SHARE and no event-cursor lock. Parallel Codemode calls of one session are admitted concurrently instead of queueing on the session row, and that session's event appends no longer wait behind the whole queue. The active-operation budget stays exact through a per-turn transaction lock around its count and insert, backed by a new partial index (migration 1970, rolling).
