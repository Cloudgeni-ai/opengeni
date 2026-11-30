---
"@opengeni/db": patch
"@opengeni/api-router": patch
---

A viewer heartbeat now reads the chat's sandbox group, touches its holder and renews the lease in one database transaction, and takes the renewed lease from that write instead of reading it again (before: a full chat read, the heartbeat and a lease reread). A viewer attach that waits for a box another holder is still starting now reads the lease at 100 ms and then backs off to once a second, and stops as soon as its request goes away, releasing its holder; requests that join a starting box through file and terminal operations back off from 250 ms to once a second the same way. Viewer refusals a wait can lift (a computer limit, an exhausted warm allowance) now name when to retry in `details.retryAfterSeconds` and `Retry-After`.
