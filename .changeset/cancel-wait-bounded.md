---
"@opengeni/db": patch
---

A cancelled statement waits at most 5 seconds (or `connect_timeout` when that is shorter) for the server to take its cancel request, where it waited up to `connect_timeout` (30 seconds by default). After that its connection is replaced, as before, instead of being used again. A cancellable transaction whose callback ends while one of its statements still runs now sends ROLLBACK or COMMIT only after that statement and its cancel have settled, so the cancel can't reach anything that ends the transaction.
