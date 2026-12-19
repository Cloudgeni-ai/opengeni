---
"@opengeni/db": patch
"@opengeni/subscriptions": patch
"@opengeni/worker-bundle": patch
---

A turn waiting for model capacity now costs workflow work in proportion to its checks and wakes, not to the minutes it waits. Two things made a waiting turn start a new workflow run about once a minute. First, its next check was pinned to the 60-second lifetime of the accounts' model lists, because each check read the lists again and every fresh list's expiry counted as a reason to look again. Now only a list that alone keeps a usable account from the turn sets a recheck at its expiry, and otherwise the waiter's own backoff of one to fifteen minutes applies. Second, the wait started a new workflow run before every sleep. Now it keeps checking in one run until that run's history reaches 250 events, which still keeps replay short when many waiting turns wake together. A wake, Pause, Steer or Cancel that arrives while a check is running now triggers another check at once, and every capacity change still wakes waiting turns immediately. Workflows already running keep replaying as recorded.
