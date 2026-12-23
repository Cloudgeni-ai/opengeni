---
"@opengeni/db": patch
---

With the patched `postgres` driver, a cancel can no longer reach a statement that is not its own:

- Once a statement has its answer, it waits at most 5 seconds (or `connect_timeout` when that is shorter) for its cancel request to be taken, where it waited up to `connect_timeout` (30 seconds by default). After that its connection is replaced instead of being used again. While the statement still runs, its cancel still has `connect_timeout` to get there.
- A cancellable transaction whose callback ends while one of its statements or savepoints still runs sends ROLLBACK or COMMIT only after they and their cancels have settled. If such a statement failed, the transaction now rolls back and reports that error, where it used to send COMMIT and report success.
- A transaction or savepoint whose callback has ended, or that sits inside one that ended, refuses further statements and savepoints with `TRANSACTION_ENDED` instead of sending them on a connection that may by then serve another caller.
- When a transaction's connection is lost, statements still waiting in it and cancels still pending settle instead of staying pending.
