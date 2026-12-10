---
"@opengeni/db": patch
---

Codemode submit takes the per-turn active-operation budget lock before the admission fence, not after it. A submit waiting for the budget now holds no session, turn or attempt row lock, so a burst of parallel Codemode calls queued on the budget no longer holds off that session's event appends until the whole queue has drained; an append waits for at most the one admission holding the budget. A replay of an existing operation id consumes no budget and skips the lock. The budget stays exact.
