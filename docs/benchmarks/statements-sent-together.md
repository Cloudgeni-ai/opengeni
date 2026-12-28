# Statements sent together

Around every model call the worker runs about 90 SQL statements. Most of the
time they took was waiting for one answer before sending the next, and planning
the same statements again on young pool connections. Three changes remove that
without changing a statement, a lock or its order.

## What changed

- **A scoped transaction sends its scope with BEGIN** (`transaction-opening.ts`).
  The callback still starts only after BEGIN and the scope succeeded. If BEGIN
  fails, the scope statement runs alone, where its transaction-local settings
  and locks end with it. Transaction modes are part of the BEGIN text instead
  of a `SET TRANSACTION` after it.
- **`sent` marks statements that leave together** (`sent-together.ts`). One
  connection runs statements in the order they were sent, each with its own
  READ COMMITTED snapshot, so a lock is still requested only after the one
  before it is held. `lockSessionEventWriteRows` sends its whole prefix this
  way. A subscription request sends its checks together and its writes together.
- **The request custody transactions form a plan family** (`plan-affinity.ts`):
  they prefer a connection that holds their plans, and plan once there.

Not sent together: the capability check of an accepted turn. A turn that is
refused access must not read the session's identity.

## Waits per transaction

Client writes to the socket between answers, counted by
`@opengeni/testing/pg-wire-proxy` and guarded by tests:

| Transaction | Before | After | Guard |
| --- | ---: | ---: | --- |
| Scoped read | 4 | 3 | `transaction-opening-postgres.test.ts` |
| Event lock prefix | 3 | 1 | `session-event-lock-pipeline.test.ts` |
| Reserve a model request | 13 | 6 | `subscription-request-pipeline-postgres.test.ts` |
| Settle a model request | 6 | 5 | same |

The guards also fix the order of the statements.

## Time

PostgreSQL 18 on the same machine, each version twice, alternating. Times are
medians over 12 fresh connections, in milliseconds, for the second to sixth use
of a connection and for later ones:

| Custody step | 2nd to 6th, before | after | later, before | after |
| --- | ---: | ---: | ---: | ---: |
| Check the source | 4.5 to 9.1 | 2.7 to 5.9 | 3.1 to 4.3 | 2.5 to 5.3 |
| Reserve | 27.8 to 32.3 | 6.3 to 11.7 | 9.7 to 11.9 | 6.3 to 11.6 |
| Settle | 10.6 to 13.7 | 3.1 to 5.8 | 3.4 to 4.9 | 3.1 to 6.2 |

PostgreSQL plans a statement for its first five runs on a connection, which is
why the first column was slow. A pool connection is replaced every few minutes.

`scripts/bench-agent-steps.ts`, 30 steps, medians of two alternating passes per
version. The machine's speed drifts, so compare the passes in order:

| Gap | Before | After |
| --- | ---: | ---: |
| Tool result to next request | 59.2 and 88.1 | 41.0 and 59.1 |
| Model end to tool start | 69.5 and 101.7 | 60.6 and 82.6 |
| Tool result to next request, 1 ms each way | 98.4 and 107.4 | 86.3 and 86.0 |
| Model end to tool start, 1 ms each way | 117.8 and 129.6 | 104.5 and 107.0 |

Every model request was identical in all passes (same digest). The fixture has
no subscription, so custody is not part of these numbers.

## Plans

A family keeps one plan for all values. Every custody statement finds its rows
by the turn, connection or operation it names; `EXPLAIN (GENERIC_PLAN)` on a
database with millions of request rows uses an index on those ids for each one.
