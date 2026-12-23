---
"@opengeni/db": patch
---

The patched `postgres` driver no longer leaves a connection stuck, or gives a query another query's answer, when a statement is cancelled while it waits or while others are in flight, when `reserve()` opens a second connection, or when a transaction begins on a full pipeline. A cancel request that arrives after its query finished no longer stops the next statement on that connection.
