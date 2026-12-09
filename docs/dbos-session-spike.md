# Spike: the session engine on DBOS Transact

Branch `pgorch/dbos-session-spike`, cut from `1b32dc6cc6` (PR #8574). Question:
should DBOS Transact 5.7.0 (open source: no Conductor, no enterprise suspend
mode, public API only) run the session loop, session wakes, durable timers,
turn dispatch/execution and cancel instead of our coordinator (leases with
fencing epochs, SKIP LOCKED, NOTIFY hints)?

**Answer: no for every area tried; keep our coordinator.** DBOS can run the
unchanged `runSessionLoop` and the parity suite passes on it, but on every
measured axis it costs more (6.5–8× statements and about 3× WAL and rows
written per turn, 12–45× idle polling, 70–480× the statements per parked
session, 35–55 KB of resident memory per parked session, timers late by
1–15 s at 5,000 parked sessions), and none of our correctness machinery goes
away: the
turn still needs our executor liveness, our self-fence and our attempt fence,
and wakes still need our counters. With DBOS's own recovery semantics
(re-run the in-flight step) a false recovery doubles the reply.

## 1. What was built

`packages/orchestrator/src/dbos/` (engine 888, SQL 244, index 15 lines) runs
the existing `runSessionLoop` through a deterministic `SessionLoopHost`:

| Area | DBOS shape in the spike |
| --- | --- |
| Session loop | One DBOS workflow per loop generation, ID `<workflowId>:g<epoch>`, on queue `pgo-s-<taskQueue>`. Every control activity, every counter read and the close are DBOS steps (`operation_outputs` rows); clock and randomness are journaled (step/message timestamps, PRNG seeded by the workflow ID, `host.randomUUID` for attempt IDs). One loop per session = one workflow ID per generation; the generation moves only on a close compare-and-set on our counters. |
| Wakes | Our counters stay on `orchestrator_sessions` (signal bumps a counter, `next_wake_at` marks the generation open); a signal to an open generation is `DBOSClient.send(wake)`, to a closed one `DBOSClient.enqueue` of the next generation. An orphan sweep re-enqueues an open generation with no live workflow (signaller died between commit and enqueue, or a send raced a finishing loop). |
| Durable timers | `DBOS.recv("wake", timeout)` (the timeout is a durable sleep). The workflow stays resident while it waits: parking in the database (`suspend`) is enterprise-only. |
| Turn dispatch/execution | Child workflow `turn:<attemptId>` on queue `pgo-t-<taskQueue>` (`workerConcurrency` = turn slots); one long step runs `runAgentTurn`, then `DBOS.send` of the outcome to the parent. A heartbeat watchdog of ours reports a turn that stopped heartbeating as the heartbeat-timeout failure (DBOS steps have no heartbeat; without it the worker-death parity tests hang). |
| Cancel | `DBOS.cancelWorkflow(turn)`; the step listens on `DBOS.stepStatus.cancelSignal`. |
| Recovery | DBOS has no executor liveness: processes heartbeat a registry row, and a control process healthy for a full timeout calls `DBOS.recoverWorkflows(deadExecutors)`. A recovered turn either reports the heartbeat-timeout failure (`turnRecovery: "lost"`: our invariant, `recoverDispatch` starts a new attempt) or re-runs its step (`"rerun"`: DBOS's own semantics). Optional `selfFence`: a turn worker whose heartbeat has been stale for a timeout cancels its turns. |

Product changes outside `dbos/`: `SessionLoopHost.randomUUID?` (+2), the
loop takes the attempt ID from it (1 line), `decodeCause` exported (1 line).

Parity: `test/integration/temporal-workflow.integration.ts` with
`OPENGENI_ORCHESTRATOR=postgres OPENGENI_SESSION_ENGINE=dbos` (the helper
backend in `test/integration/helpers/orchestrator.ts`): **61 pass, 4 skip
(Temporal-only), 0 fail**, so the unchanged loop runs real session scenarios
(approvals, interruptions, capacity waits, worker death, goal continuation,
deletion) on DBOS. `postgres-orchestrator.integration.ts` was not ported: it
tests coordinator internals with several workers, owners and outage pools in
one process, which the DBOS singleton (one executor per process) cannot model.

Hybrids tried: the turn path in "lost" mode with our self-fence and
registry is the "our fencing kept for the turn" hybrid; wakes on our
counters with DBOS only delivering is the "DBOS for wakes/timers" hybrid.
Both are measured below; neither removes our code (§5).

## 2. Method

`scripts/operator/bench-session-engines.ts`: one harness, both engines
(`BENCH_ENGINE=ours|dbos`), the same stand-in activities, a fake model
server in the parent (counts model calls per message), control and turn
workers as separate processes, PostgreSQL 17.12 with `pg_stat_statements`,
4 vCPU / 8 GB sandbox, bun 1.4.5. A turn claims its message under its
attempt ID, calls the model, and commits its reply only while its attempt is
still current (the product's attempt fence). A network cut routes the victim
turn worker through an in-process TCP proxy that holds all bytes (TCP
retransmission semantics) and releases them on heal. Statements and WAL are
the runtime role's (`pg_stat_statements`, bench tables excluded); rows are
`n_tup_ins+upd+del` on `orchestrator_*`, `dbos.*` and the executor registry.
Turn lease (ours) = executor timeout (DBOS) = 15 s; heartbeat/renew every 5 s.
DBOS knobs: queue poll 1,000 ms (default) and 100 ms; `recv` poll 10 s
(default) and 60 s; pool 10 (default) and 40. The DBOS cancel, timer, kill,
network-cut, false-recovery and parked runs use queue poll 100 ms (in DBOS's
favour); "default" in those rows means the other knobs at their defaults.

## 3. Measurements

| Metric | Ours (1b32dc6) | DBOS default | DBOS tuned |
| --- | --- | --- | --- |
| Statements per turn (200 sessions × 5 turns) | 10.9 | 85.8 | 74.2 (q100) |
| Statements per turn (20 × 10, unloaded) | 16.1 | 104.4 | 107.3 (q100) |
| WAL bytes per turn (engine statements / all sources) | 5,107 / 6,062 | 14,879 / 16,264 | 13,292 / 15,740 |
| Rows written per turn | 7.0 | 20.2 | 19.3 |
| Rows locked per turn | 1.5 | 11.8 | 10.3 |
| NOTIFY statements per turn | 1.1 (outside state transactions) | 0 (trigger NOTIFY inside the send/enqueue transaction) | 0 |
| Message → turn start p50 / p95 (unloaded) | 26 / 85 ms | 1,344 / 2,001 ms | 171 / 355 ms (q100) |
| Message → turn start p50 / p95 (200 sessions burst) | 284 / 706 ms | 1,687 / 2,681 ms | 1,819 / 2,154 ms |
| Turn end → loop (child-to-parent wake) p50 / p95, unloaded | 8 / 30 ms | 72 / 403 ms | 22 / 82 ms |
| 1,000 turns wall time (200 sessions burst) | 4.0 s | 12.8 s | 11.4 s |
| Idle statements/s (turn + control process) | 2.5 | 30.5 | 104–112 (q100) |
| Idle WAL bytes/s | 0 | 54 | 68–76 |
| Idle session (closed) per minute | 0 statements | 0 statements | 0 |
| Parked session per minute, 1,000 parked (statements) | 0.16 | 18.1 | 6.1 (recv 60 s) |
| Parked session per minute, 5,000 parked (statements) | 0.03 | 14.8 | 5.2 (recv 60 s); 2.2 (recv 60 s, pool 40) |
| Statements/s with 5,000 parked | 2.6 | 1,232 | 432; 185 (pool 40) |
| Control RSS per parked session (1k / 5k) | ≈0 (parked in DB) | 55 KB / 34 KB | 51 KB / 35 KB |
| Wake latency of a parked session p50 / p95 (1k; 5k) | 12 / 16; 13 / 20 ms | 12 / 80; 11 / 18 ms | 14 / 36; 11 / 32 ms |
| Timer lateness, 5 s timer, 100 sessions p50 / p95 | 1 / 6 ms | 91 / 105 ms | — |
| Timer lateness, 150 s timer, 1,000 sessions p50 / p95 | 30 / 53 ms | 397 / 577 ms | 444 / 596 ms |
| Timer lateness, 150 s timer, 5,000 sessions p50 / p95 / max | 39 / 66 / 361 ms | 7.5 / 15.4 / 16.0 s | 8.6 / 14.5 s (recv 60 s); 1.1 / 1.5 / 2.1 s (pool 40) |
| Cancel: signal → loop settles p50 / p95 | 9 / 11 ms | 17 / 24 ms | — |
| Cancel: signal → turn aborted p50 / p95 | 16 / 21 ms | 354 / 583 ms (1 s cancel poll) | — |
| Worker kill -9 mid-turn → new attempt starts | 17.7 s | 17.9 s (lost) / 17.9 s (rerun) | — |
| Connections per process (turn / control, incl. LISTEN) | 2–8 / 3–13 | 5–9 / 5–18 | — |

Notes. "Idle session per minute" is 0 for both: a closed ours row and a
completed DBOS workflow cost nothing. The parked numbers are the cost of
waiting: ours parks the loop in the row (`next_wake_at`) after 60 s, DBOS
keeps a resident workflow that polls `notifications` and `workflow_status`
every `recv` poll. DBOS's per-turn cost is its journal: ~10 steps per turn
(one per control activity, counter read and close), each a transaction with
a recorded-output lookup, an owner check `FOR NO KEY UPDATE`, an
`operation_outputs` insert and a cancellation check.

## 4. Double-run behaviour

Three sessions per case, one message each; "calls" = model calls per
message, "replies" = committed replies per message.

| Fault | Ours | DBOS lost | DBOS lost + self-fence | DBOS rerun |
| --- | --- | --- | --- | --- |
| Kill -9 mid-turn | 2 calls (one dead), 1 reply | same | — | 2 calls, 1 reply |
| Network cut 5 s (< lease) | 1 call, 1 reply, kept the turn | same | same | same |
| Network cut 35 s, model done during the cut (`long`) | 2 calls, 1 reply; victim stops itself at 28 s; recovery 17.5 s | 2 calls, 1 reply; victim runs on and its late write is rejected by the attempt fence at 38.9 s (after heal) | 2 calls, 1 reply; victim stops at 13.5 s | 2 calls, **2 replies** |
| Network cut 35 s, model call outlasts it (`zombie`) | 2 calls, 1 reply; victim stops at 30 s | 2 calls, 1 reply; victim runs to 58 s, write rejected by the attempt fence | 2 calls, 1 reply; victim stops at 14 s | 2 calls running 40 s side by side under the same attempt; the victim committed at 58 s, the rescuer's re-run was still in flight when the window closed (it would pass the same attempt fence) |
| False recovery of a live, connected executor | sweeper declares the lease lost: victim stops at its next renewal (3.6 s), 2 calls, 1 reply | `recoverWorkflows`: victim is never told, runs the whole turn (13 s), 2 calls, 1 reply (attempt fence) | same as lost (heartbeat is healthy) | 2 calls, **2 replies** |

Findings. Every DBOS configuration runs a falsely recovered turn twice,
concurrently, to completion: DBOS's `owner_xid` fence stops the stale
execution only at its next journal write (the step's own end), and
`cancelSignal` reacts to CANCELLED only, not to a lost claim. DBOS's own
semantics (re-run the in-flight step under the same attempt) doubles the
output; only our attempt fence (a new attempt ID per recovery, the "lost"
mode) keeps one reply. Stopping the stale turn early needs our heartbeat
registry and a self-fence timer. Our self-fence waits one extra lease so a
database outage shorter than about two leases keeps turns; the spike's DBOS
self-fence stops at one timeout, which is faster but kills turns on a
15-second failover: a policy choice, not an engine difference.

## 5. Objections re-verified (5.7.0 source and docs)

| Objection | Status | Evidence |
| --- | --- | --- |
| (a) A turn is one long step: no in-step heartbeat, fencing or mid-step cancel | **Mostly still true.** New since the objection: 5.7 fences the journal with `owner_xid` (`checkOwner` takes `FOR NO KEY UPDATE` and throws `DBOSWorkflowConflictError`, `system_database.js` `checkOwner`), and steps get `timeoutSignal` and `cancelSignal`. Still true: no step heartbeat or lease, no executor liveness (no Conductor), `cancelSignal` fires only on CANCELLED via a 1 s poll, so a stale or falsely recovered step runs to its end. | §4; `dist/src/system_database.js` (`checkOwner`), `dist/src/context.js` (`cancelSignal`), `DBOS.recoverWorkflows` in `dist/src/dbos.d.ts`. |
| (b) Deterministic replay and a per-step journal add writes | **Still true, measured.** 7–10× statements, 2.9× WAL, 2.9× rows written per turn; the loop must also be made deterministic (journaled clock, seeded randomness, journaled attempt IDs). | §3; `operation_outputs` insert per step. |
| Waiting workflows stay resident | **Still true.** `suspend` on `recv`/`sleep` "requires suspend mode, a Transact Enterprise feature". | `dist/src/dbos.d.ts` lines 125–170. |
| `DBOS.send` NOTIFYs inside the transaction | **Still true** (trigger from migration `20240123183030_triggers` when `useListenNotify`). Violates our invariant 6 (no NOTIFY inside state-changing transactions). | DBOS migrations. |
| Queues dequeue by polling | **Still true.** `minPollingIntervalMs` default 1 s; no NOTIFY wake. Tuning to 100 ms gets 171 ms message→start at 104–112 idle statements/s. | §3. |
| Process-wide singleton | **Still true.** One executor per process: the integration tests that model several workers in one process cannot run on DBOS as written. | Spike test helper. |

## 6. Recommendation per area

| Area | Recommendation | Evidence |
| --- | --- | --- |
| Session loop | **Ours** | DBOS adds a journal (≈10 steps per turn: 85–107 statements vs 11–16), forces determinism onto the loop, keeps every waiting loop in memory, and still needs our counters and generation CAS for one-loop-per-session. |
| Session wakes | **Ours** | DBOS has no lost-wake-safe signal-with-start in open source: the counters, `next_wake_at` and an orphan sweep stay; `send` adds a NOTIFY inside the transaction. Wake latency is equal (11–14 ms p50) so there is nothing to gain. |
| Durable timers | **Ours** | Parked DBOS sessions cost 2–18 statements per minute each and 35–55 KB of RSS; at 5,000 they fire 1–15 s late (ours 39 ms p50). Ours costs ≈0 while parked. |
| Turn dispatch/execution | **Ours** | Message→turn start 26 ms vs 171 ms (tuned, 45× idle polling) or 1.3 s (default). Correct recovery still needs our registry, our self-fence and a new attempt per recovery; DBOS's native re-run doubles output. |
| Cancel | **Ours** | 16 ms vs 354 ms p50 to abort the turn; DBOS cancels only via a 1 s status poll. |
| Recovery after worker death | Equal | 17.7 s vs 17.9 s at the same 15 s timeout; DBOS needs our liveness registry to get there at all. |
| Hybrid: DBOS for timers/wakes only | **No** | It is the costly half (resident waits, polling, in-transaction NOTIFY) and keeps all our counter code. |
| Hybrid: DBOS turns with our fencing | **No** | Keeps our registry, self-fence, attempt fence and `recoverDispatch` path; adds queue polling latency and the journal. Nothing of the turn runner's 615 lines is replaced by something smaller. |

Where DBOS does fit: jobs, background workflows and crons (the sibling
`pgorch/dbos-variant`): short steps, no hour-long single step, no parked
population, retries and scheduling are the value.

## 7. Line-count impact

| | Lines |
| --- | --- |
| Spike product code (`dbos/engine.ts`, `dbos/sql.ts`, `dbos/index.ts`) | 1,147 |
| Spike edits to existing product files | +4 / −2 |
| Spike test helper (`OPENGENI_SESSION_ENGINE=dbos` backend) | +111 / −2 |
| Bench harness (both engines, faults) | 789 |
| Ours that full adoption could delete | coordinator 1,545 + turn runner 615 + wake 350 + most lease/claim/dispatch SQL in `sql/sessions.ts` (≈1,300 of 1,939) ≈ 3,800 |
| Ours that stays with DBOS | counters/signal SQL, `session-loop.ts` 841 (now determinism-bound), stuck checker 1,537 (re-targeted at DBOS tables), runtime 1,171 |
| Not prototyped, still needed for production on DBOS | Temporal cutover and workspace moves (today fenced by session leases and epochs: `cutover.ts` 717, `workspaces.ts` 186, `routing.ts` 203), retention of `workflow_status`/`operation_outputs` (≈20 rows per turn), status metrics, `applicationVersion`/`DBOS.patch` discipline for every loop change, multi-worker test rewrites |

The honest net: ~3,800 lines deletable against ~1,150 added in the spike
plus the unbuilt items above, which today rely on the lease/epoch model that
DBOS would remove. The reduction is real but smaller than it looks, and it
buys a slower, costlier engine with the same correctness code on top.

## 8. What `pgorch/dbos-variant` should integrate

- Nothing of the session side. Keep `packages/orchestrator/src/sessions/*`,
  `sql/sessions.ts`, `wake/*` and the turn runner as on `1b32dc6`.
- Optional, harmless and useful whichever way: the bench harness
  `scripts/operator/bench-session-engines.ts` (its `ours` mode measures the
  coordinator with faults: kill, network cut through a proxy, false recovery,
  parked populations) if the variant wants a regression bench.
- If the variant runs DBOS in the same process as the session engine (for
  jobs): DBOS's queue poller adds ~15 statements/s per process at the
  default 1 s poll and ~55/s at 100 ms; its `send`/`enqueue` NOTIFY inside
  the transaction; and the singleton means one DBOS app per process.

## 9. Limits of the spike

- Stand-in activities and a fake model: the turn is a model call plus an
  attempt-fenced reply, not the product's `runAgentTurn`.
- One sandbox (4 vCPU); absolute latencies under the 200-session burst are
  partly the box. Relative costs per turn and per parked session are not.
- The DBOS engine is a spike: no cutover, workspace moves, retention or
  status metrics.
