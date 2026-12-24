---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Requests waiting for a slow Connected Machine to answer no longer each read the database once a second to see whether the machine's connection was replaced. The requests of one process that wait on the same machine share that read, at most two a second, and still stop waiting within seconds when another agent process takes over the connection.
