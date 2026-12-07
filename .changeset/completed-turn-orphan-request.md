---
"@opengeni/db": patch
---

A request that a completed turn left open (for example a credential renewal write whose outcome became unknown as the turn ended) no longer keeps its sandbox from draining. It is handled like a request a crashed worker left behind: a point-in-time drain or a compute group-end delete goes ahead, and the request is settled once the box is gone. Before, a compute sandbox in that state stayed draining for good.
