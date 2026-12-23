---
"@opengeni/db": patch
---

The patched `postgres` driver no longer leaves a connection stuck, or gives a query another query's answer, when a statement is cancelled while it waits or while others are in flight, when `reserve()` opens a second connection, or when a transaction begins on a full pipeline. A cancel request that arrives after its query finished no longer stops the next statement on that connection.

`cancel()` now also settles over TLS, waits at most `connect_timeout` (30 seconds when that is off) and rejects when the request could not be sent. It reaches the server of its own connection when several hosts are configured, and a connection whose cancel request may still arrive is replaced after its answer.

A statement that fails after its first rows, or loses its connection then, no longer leaves empty rows at the start of the next answer on that connection.
