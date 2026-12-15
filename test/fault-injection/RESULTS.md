# Fault-injection results

Runs on the dev VM (16 vCPU, PostgreSQL 17 `pgvector/pgvector:pg17`,
NATS, Temporal), turn lease 15 s (the shortest the settings allow), the
coordinator's 30 s session lease. Replay any run with its seed and flags
(`run.ts` prints the exact command); a replay repeats the fault plan and
the workload's choices, not the interleaving.

Heads: `17d7fec498` is the first PR head; `24e68134a5` and `81bbc2b85a` later
PR heads; `4afdccaf91` and `603c37a919` the PR heads with W1's review fixes, and
`24d1baa29c` and `1b32dc6cc6` the last PR heads. Each run used this
branch merged with that head (the harness commit is named where it matters).

## Long runs

Profile `long` with `--moves --cutover` (from 24e68): 3 API processes, 3
control workers, 3 turn workers, a Temporal worker; the global drain/fence
flips and per-workspace moves of three Temporal-default workspaces run with
the other faults. At most 200% CPU per run.

In total 25.98 hours of long-run faults (8101 8.28 h, 8202 0.85 h, 8203
8.25 h, 8301 3.0 h, 8402 0.6 h, 8501 4.0 h, 8601 1.0 h).

| Seed | Head | Fault time | Messages accepted | Turns | Faults injected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| 8101 | 17d7fec | 8.28 h | 15450 (+693 unknown) | 16777 | 936 | 62 violations, all classified below |
| 8202 | 24e6813 | 0.85 h (stopped to move to 81bbc2b) | | | | 0 violations |
| 8203 | 81bbc2b (`cf79553c12`) | 8.25 h | 25175 (+175 unknown) | 26412 | 736 | 59 violations, all classified below |
| 8301 | 4afdcca (`4c8b6a1ac3`, harness `738633d423`) | 3.0 h | 8815 (+38 unknown) | 9240 | 287 | PASS |
| 8402 | 603c37a (`f0cd36cc54`, harness `0f4eaa016c`) | 0.6 h (stopped to move to 24d1baa) | 2403 | | 78 | 0 violations up to then |
| 8501 | 24d1baa (`6a9454c54c`) | 4.0 h | 15254 (+11 unknown) | 15900 | 334 | 44 violations: 42 from a harness error (a stale Temporal workflow from run 8402), 2 now classified; see below |
| 8601 | 1b32dc6 (`6ec4d38f2d`) | 1.0 h (confirmation on the final head) | 3855 (+13 unknown) | 4027 | 87 | PASS |

Seed 8101 faults: kill 177, pause past the lease 146, LISTEN reset 112,
NOTIFY drop 105, Postgres latency 101, partition 118, connection reset 78,
outage 31, cutover flip 68 (244 skipped while the target was busy). 16656
turns completed and 121 cancelled; 18279 attempts, 1378 turns retried, 1880
late writes rejected by fencing, 754 timer turns, 17615 model calls (7 by a
zombie), 959 jobs accepted and 868 dispatched. Settled 106 s after the
faults stopped; no stuck work. Violations: 49 `once_due_before_saved`, 11
`wait_timeout_after_failed_wait` (finding 3), 1 `completed_without_reply`
(finding 5), and 20 API crashes (defect 3).

Seed 8203 faults: kill 127, pause 110, LISTEN reset 83, NOTIFY drop 62,
latency 76, partition 81, connection reset 38, outage 10, cutover flip 47,
workspace move 102 (103 moves, 0 failed; 216 skipped while busy). 26174
turns completed and 238 cancelled; 28072 attempts, 1609 turns retried, 2771
late writes rejected, 1196 timer turns, 27355 model calls (540 abandoned, 6
by a zombie), 1553 jobs accepted and 1422 dispatched (76 skipped by a
paused session). Settled 116 s after the faults stopped. No stuck work: 0
suspects during faults, 0 at the end, the engine's stuck-work checker ran
in 497 of 497 minutes and found and repaired nothing (4 checks failed
during outages). Violations: 54 `once_due_before_saved` (every one had its
runAt before, or within 0.26 s after, the create returned 201), 2
`wait_timeout_after_failed_wait`, 1 `job_run_skipped` (a harness false
positive, fixed in `8292c63492`: the scheduled turn waited 4.5 minutes in
its session's queue and the workload then cancelled the session), 2
`completed_without_reply` (finding 5); 142 known
`rerun_after_committed_reply`; 7 API crashes (defect 3; this head predates the
fix).

Seed 8301 faults: kill 55, pause 48, LISTEN reset 21, NOTIFY drop 24,
latency 20, partition 21, connection reset 14, outage 4, cutover flip 22,
workspace move 38 (32 moves; the other moves were refused by the operator
script while a process ran Postgres as the global primary, which is by
design; the harness now counts them as refused, `f95305e254`). 9147 turns
completed and 93 cancelled; 9799 attempts, 548 turns retried, 953 late
writes rejected, 426 timer turns, 9569 model calls (3 by a zombie), 483
jobs accepted and 443 dispatched. Settled 74 s after the faults stopped.
All four invariants held, the stuck-work checker ran in 181 of 181 minutes
and repaired nothing, and no process exited unexpectedly (defect 3 fixed).
Known findings: 63 `rerun_after_committed_reply`, 18
`once_due_before_saved` (every one with its runAt before, or within 0.46 s
after, the API answered the create).

Seed 8501 faults: kill 52, pause 53, LISTEN reset 33, NOTIFY drop 30,
latency 31, partition 40, connection reset 13, outage 7, cutover flip 34,
workspace move 41 (31 moves, 0 failed, 11 refused while a process ran the
global Postgres primary; 138 faults skipped while the target was busy).
15736 turns completed and 164 cancelled; 16935 attempts, 1020 turns
retried, 1806 late writes rejected, 694 timer turns, 16468 model calls (8
by a zombie), 895 jobs accepted and 832 dispatched (51 skipped by a paused
or cancelled session). Settled 77 s after the faults stopped. No stuck
work and no repair without a fault: the stuck-work checker ran in 239 of
241 minutes and found and repaired nothing, and no process exited
unexpectedly. Known findings: 90 `rerun_after_committed_reply`, 11
`once_due_before_saved`, 1 `wait_timeout_after_failed_wait`.

The run failed with 44 violations, all explained:

- 42 (18 `timer_never_answered`, 24 `reply_committed_twice`) were caused by
  the harness, not the engine. The dev VM's runs shared one Temporal
  namespace, and stopped run 8402 had left the engine's singleton wake
  dispatcher open on its own task queue (see "Harness holes"). From minute
  14, after the first flip back to Temporal, wakes of Temporal-backed
  sessions waited in the outbox (93 overdue rows). Every one of the 42 has
  its time between 09:27 and 09:55; the stale workflows were terminated at
  09:54:36 and the outbox drained within two minutes. Mechanism, for
  example session `12f98c6e`: the wait of s43.10 (due about 09:28) fired
  only at 09:33:29, after messages s43.11 to s43.13 had been answered, so
  no turn answered the timer, and the wake turn answered the newest
  message (s43.13) a second time. All 25 double replies in this run came
  from a turn woken by a wait that fired more than 60 s late.
- 1 `reply_committed_twice` (s789.28, 12:43) is finding 9: turn `39d0f0c4`
  armed the wait of s789.18, was recovered (`claimed_attempt_database_failure`)
  and answered, and the wait fired later. The classifier now reports it as
  the known `wait_timeout_after_recovered_wait` (`53cadcb35f`).
- 1 `job_run_skipped` (s828.7) was a harness false positive: its scheduled
  update waited 131 s behind six user messages and the workload then
  cancelled the session (`scheduled_update_cancelled`). Now counted like a
  cancelled scheduled turn (`6ec4d38f2d`).

Seed 8601 (the final head, with the per-run Temporal namespace) faults:
kill 6, pause 7, LISTEN reset 9, NOTIFY drop 11, latency 12, partition 11,
connection reset 4, outage 7, cutover flip 4, workspace move 16 (14 moves,
0 failed, 3 refused while Postgres was the global primary). 3972 turns
completed and 55 cancelled; 4285 attempts, 263 turns retried, 427 late
writes rejected, 167 timer turns, 242 jobs accepted and 233 dispatched (8
skipped by a paused session). All four invariants held: 0 stuck-work
suspects during the faults, settled 67 s after them, the stuck-work checker
ran in 59 of 61 minutes (6 checks failed during outages) and found and
repaired nothing, no unexpected process exit. Known findings: 21
`rerun_after_committed_reply`, 1 `once_due_before_saved`, 1
`wait_timeout_after_recovered_wait`.

## Short runs

Profile `short` (the CI job: 2 API, 2 control, 2 turn workers, 5 minutes of
faults, then settle and the final checks).

| Seed | Head | Flags | Result |
| --- | --- | --- | --- |
| 200 | 17d7fec | | PASS |
| 104 | 17d7fec | | found defect 2 |
| 105 | 17d7fec | `--cutover` | PASS |
| 401 | 24e6813 | `--moves` | PASS, 185 messages |
| 402 | 24e6813 | `--moves --cutover` | PASS, 268 messages |
| 403 | 24e6813 | `--moves --cutover`, round trips | PASS, 306 messages, stuck-work checker seen 12/12 minutes |
| 501 | 81bbc2b | `--duration 10m --faults pg_outage` | FAIL before the fix of defect 3: 9 API crashes, 2 turns failed `worker_death_redispatch_exhausted` |
| 501 | 81bbc2b + fix | same | PASS: 31 outages, 0 crashes, 44 messages |
| 601 | 4afdcca | | 149 messages, 152 turns; 2 known reruns; 1 `job_never_ran` that is `once_due_before_saved` (its schedule was registered 30.5 s after its runAt; the classifier then looked only at the task row and was fixed in `8d95cc8a9c`) |
| 502 | 4afdcca | `--duration 10m --faults pg_outage,pg_reset,pg_partition` | PASS: 23 partitions, 13 resets, 4 outages, 139 messages, 0 crashes |
| 701–705 | 603c37a (`f0cd36cc54`) | the CI job's command, 5 times in a row | 5/5 PASS; wall 398, 429, 433, 484 and 516 s; 14–25 faults, 112–255 messages each; 0 stuck-work repairs; 0 unexpected exits; 2–3 known reruns each |
| 801–805 | 24d1baa (`6a9454c54c`) | the CI job's command, 5 times in a row | 5/5 PASS; wall 466, 437, 442, 406 and 402 s |
| 901 | 1b32dc6 (`10d4b0d8fb`) | the CI job's command | harness error: the new per-run Temporal namespace's readiness probe misread its own probe id (fixed in `0e5e4caf23`) |
| 921–923 | 1b32dc6 (`0e5e4caf23`) | the CI job's command, 3 times | 922 and 923 PASS (wall 491 and 464 s); 921 FAIL (wall 492 s) with one new case, finding 9, now classified (`53cadcb35f`) |
| 931–934 | 1b32dc6 (`53cadcb35f`) | the CI job's command, 4 times in a row | 4/4 PASS; wall 513, 438, 489 and 426 s; 0–3 known findings each |
| 941–943 | 1b32dc6 (`6ec4d38f2d`) | the CI job's command, 3 times | 943 PASS (wall 429 s); 941 and 942 FAIL (wall 402 and 457 s), each with one `completed_without_reply` whose cause they revealed (finding 5), now classified (`5cfb35aa60`) |
| 951–955 | 1b32dc6 (`5cfb35aa60`, the final harness) | the CI job's command, 5 times in a row | 5/5 PASS; wall 395, 456, 395, 397 and 403 s; 14–23 faults, 93–302 messages each; 0 stuck-work repairs; 0–3 known findings each |
| 935 | 1b32dc6 (`53cadcb35f`) | `--moves --cutover` on external services (its own Temporal namespace) | PASS: 175 messages, 180 turns, 4 cutover flips, 0 stuck-work repairs |

## Network cut

Lease 15 s; short cut 6 s; long and zombie cuts 45 s; alternating an
iptables DROP in the victim container's network namespace and `docker
network disconnect`. Every case of every run passed: 0 lost turns, 0
double execution, 0 accepted late writes, and every client SSE stream saw
the turn complete once and the reply once, in order, to the end, with no
zombie reply visible. Each long case had 3 `late_rejected` events.

Medians (min to max), in seconds:

| Measure | 306 (17d7fec) | 307 (81bbc2b) | 308 (4afdcca) |
| --- | --- | --- | --- |
| Short cut: restore to completion | 14.1 (13.2–15.2) | 13.5 (12.3–13.7) | 13.2 (13.1–13.2) |
| Long cut: dispatch declared lost | 17.6 (15.3–18.1) | 14.2 (12.1–15.3) | 13.5 (11.8–15.4) |
| Long cut: redispatch started | 19.3 (17.5–19.9) | 14.4 (12.3–15.5) | 13.7 (12.0–15.8) |
| Long cut: rescuer's model call (takeover) | 25.2 (19.4–27.2) | 16.3 (14.1–16.8) | 14.9 (13.0–16.9) |
| Long cut: turn completed | 52.7 (47.4–53.8) | 41.6 (39.6–42.5) | 40.6 (38.3–42.2) |
| Restore to first late write rejected | 8.4 (7.5–8.8) | 7.7 (6.6–8.6) | 7.6 (7.4–8.0) |
| Restore to old attempt quiesced | 14.5 (8.3–16.3) | 14.0 (12.7–14.8) | 13.7 (8.2–13.9) |

Lost, redispatch, takeover and completion are measured from the cut. The
short cut adds about 0 to 2 s to a model stream of cut + 15 s. From 81bbc2b
the turn is recovered about 10 s sooner.

From seed 309 each iteration adds a `zombie` case: the cut is 45 s as in
`long`, but the victim's model call is still streaming when the cut ends,
so the victim is mid-turn the whole time its lease runs out. Seed 309
(4afdcca, harness `738633d423`, 4 iterations, 12 cases) passed: 0 lost,
0 double, 0 accepted late writes, 24 rejected, the client stream correct in
every case.

| Seed 309, median (min to max), s | long | zombie |
| --- | --- | --- |
| Dispatch declared lost | 14.9 (14.0–15.2) | 14.1 (13.8–15.2) |
| Redispatch started | 15.3 (14.2–15.6) | 14.4 (14.1–15.5) |
| Takeover | 16.4 (15.0–17.0) | 15.6 (15.3–16.4) |
| Turn completed | 41.7 (40.3–42.4) | 76.0 (75.8–76.8) |
| Restore to first late write rejected | 7.8 (7.5–7.9) | 7.7 (7.5–7.9) |
| Restore to old attempt quiesced | 13.9 (13.7–14.1) | 10.8 (9.2–13.6) |
| Victim's model call stopped, from the cut | 23.0 (ended, unsent) | 54.7 (54.0–55.0), abandoned after the restore |

The zombie turn completes later because the rescuer re-runs the whole model
call (cut + 15 s). On 4afdcca the zombie victim did not stop on its own
during the cut: its model call was abandoned about 10 s after the network
came back, once its writes were fenced. Short cuts: restore to completion
13.1 s median (13.0–14.1).

Seed 310 (603c37a, combined `f0cd36cc54`, 4 iterations, 12 cases) passed
the same way (22 late writes rejected, 0 accepted). With W1's turn
self-abort on its own timer, the zombie victim now stops its turn during
the cut, by itself:

| Seed 310, median (min to max), s | long | zombie |
| --- | --- | --- |
| Dispatch declared lost | 15.2 (13.8–16.3) | 16.3 (13.9–16.4) |
| Redispatch started | 15.4 (14.0–16.4) | 16.4 (14.1–16.6) |
| Takeover | 16.8 (15.1–17.4) | 17.5 (14.8–17.6) |
| Turn completed | 42.2 (40.4–42.8) | 78.0 (75.2–78.0) |
| Restore to first late write rejected | 7.4 (7.4–8.5) | 3.0 (1.0–3.7) |
| Restore to old attempt quiesced | 13.7 (13.6–14.7) | 6.5 (3.1–7.9) |
| Victim's model call stopped, from the cut | 23.0 (ended, unsent) | 29.4 (27.2–29.5), aborted during the cut in 4 of 4 |

The victim aborts its turn about two leases (29 s) after the cut, before
the network returns, so after the restore it has less to write and is
fenced and quiesced in about half the time. Short cuts: restore to
completion 13.1 s median (13.1–13.1).

Seed 311 (1b32dc6, combined `53cadcb35f`, 4 iterations, 12 cases) passed:
12 messages, 12 turns completed, 12 committed replies (one per message), 0
lost, 0 double, 23 late writes rejected and 0 accepted, every client stream
correct. The zombie victim again aborted its turn during the cut in 4 of 4.

| Seed 311, median (min to max), s | long | zombie |
| --- | --- | --- |
| Dispatch declared lost | 15.0 (13.6–16.0) | 16.5 (12.5–17.1) |
| Redispatch started | 16.0 (14.0–16.3) | 16.7 (12.7–17.2) |
| Takeover | 20.7 (15.5–20.8) | 17.8 (13.5–18.0) |
| Turn completed | 46.2 (40.8–46.8) | 78.3 (75.0–79.2) |
| Restore to first late write rejected | 7.8 (7.5–8.5) | 4.6 (0.4–7.4) |
| Restore to old attempt quiesced | 14.7 (13.7–14.8) | 7.5 (5.2–8.8) |
| Victim's model call stopped, from the cut | 23.0 (ended, unsent) | 29.7 (25.8–30.1), aborted during the cut in 4 of 4 |

Short cuts: restore to completion 13.6 s median (13.2–14.6).

Replay: `bun test/fault-injection/run.ts --scenario netcut --seed 308 --iterations 6`.

## Bugs found and fixed

1. **A turn worker with a turn lease of 15 to 20 s refused to start.** The
   settings accept `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` from 15 s, but the
   turn runner renewed every 10 s and requires at least two renewals per
   lease. Fix: the default renewal cadence is `min(10 s, lease / 3)`
   (`defaultTurnRenewEveryMs`, packages/orchestrator/src/sessions/turn-runner.ts);
   regression test packages/orchestrator/test/turn-runner-lease.test.ts.
2. **A pg-boss step held by a killed control worker stayed active up to
   10 minutes past its expiry** (seed 104: a scheduled task's dispatch step,
   so its `scheduled_task_runs` row stayed queued). pg-boss 12 expires jobs
   only in a supervise pass that claims the queue's monitor interval, which
   was 600 s. Fixed on the PR branch too (monitor interval 30 s); the
   regression test "the next supervise pass retries a step whose worker died
   past its expiry" (apps/worker/test/orchestrator-jobs-postgres.test.ts)
   fails with 600 s and passes with 30 s.
3. **Every database outage crashed the API in Postgres mode.** In 8101 the
   API processes exited 20 times ("Opengeni API fatal process failure
   (api_unhandled_rejection)"), each after a `pg_outage` or `pg_partition`.
   The diagnostics preload (`diagnostics-preload.ts`) showed the reason:
   `ERR_UNHANDLED_ERROR` from pg-boss's EventEmitter. The API's send-only
   pg-boss (`openApiPostgresJobs`) refreshes its queue cache in the
   background; when that query failed (read ECONNRESET), pg-boss emitted
   `error` with no listener, which Node turns into an exception. The
   worker's pg-boss already had a listener. In production a database
   failover would have restarted every API process at once. Fix
   (`058941a869`): `logApiPgBossErrors` attaches the listener before
   `start()` and logs the errors as warnings; test
   apps/api/test/orchestrator-api-pg-boss-errors.test.ts. Seed 501 with
   only outages: before, 9 API crashes in 10 minutes and 2 turns failed
   `worker_death_redispatch_exhausted`; after, 0 crashes in 31 outages.

## Findings reported, not fixed

1. **`rerun_after_committed_reply`** (fixed after these runs when the reply
   reached conversation history; now a violation). The recovered attempt
   reads the turn's committed answer (`readCommittedTurnFinalAnswer`,
   packages/db) and settles the turn with it instead of running the model
   again (apps/worker/src/activities/agent-turn/claim.ts), and a repeated
   final answer is not appended twice (`withoutRepeatedTurnFinalAnswersTx`).
   Regression tests: test/integration/worker-restart.integration.ts
   ("database loss after the reply was committed ...", both engines) and
   packages/db/test/session-turn-final-answer.test.ts. The remaining case,
   formerly the known finding `rerun_before_reply_history`, is fixed too and
   is now a violation: the response's `agent.message.completed` committed
   with its usage before the SDK added the response's items to its history,
   so a worker death between the two left a shown reply that conversation
   history did not have, and recovery ran the model again (2 times in the
   short profile with seed 1). A reply's history items now commit in that
   same transaction (apps/worker/src/activities/agent-turn/history-sink.ts);
   regression test "database loss while saving a reply's history never
   shows that reply without it" (same file, both engines). Original
   finding: Temporal had the same semantics. An attempt commits its final
   reply (`agent.message.completed`) and is then interrupted before the turn
   settles: a session pause, a lost lease, or a worker death (a kill, or a
   connection reset during finalization). Recovery closes the attempt
   `lease_lost_recoverable` and runs the whole turn again, so the model runs
   twice and the user sees two replies. Fencing holds (each reply belongs to
   the attempt that was current when it was written). Seen with seeds 101,
   102 and 104 (7 times in 5 minutes with 104). Suggested fix: when the
   interrupted attempt already committed its final answer, recovery settles
   the turn instead of re-running it.

   Same on both engines. Counted by the engine that ran the interrupted
   attempt (a `pg:` run id is the Postgres engine, any other a Temporal
   run), against the answering model calls each engine made:

   | Run | Postgres reruns / answering calls | Temporal reruns / answering calls |
   | --- | --- | --- |
   | 8101 (17d7fec) | 127 / 10847 (1.17%) | 51 / 6009 (0.85%) |
   | 8203 (81bbc2b) | 61 / 10841 (0.56%) | 81 / 15316 (0.53%) |
   | 8301 (4afdcca) | 29 / 4467 (0.65%) | 34 / 4676 (0.73%) |
   | 8501 (24d1baa) | 43 / 7494 (0.57%) | 47 / 8268 (0.57%) |
   | 8601 (1b32dc6) | 2 / 960 (0.21%) | 19 / 3038 (0.63%) |

   The interruptions are the same on both: a session pause after the reply
   was committed (the most common), a worker death, or a claimed-attempt
   database failure during finalization. 8101 ran Postgres under more
   database faults (its higher Postgres rate); over 8203, 8301 and 8501 the
   rates match (Postgres 133 / 22802, 0.58%; Temporal 162 / 28260, 0.57%).
   Verdict: this is the agent-turn runtime's at-least-once recovery, which
   both engines share; it is not a regression of the Postgres engine and
   needs no engine change to ship. It is still a user-visible defect (the
   person sees the answer twice) worth fixing in the turn runtime as
   suggested above.
2. **A transient authentication error parks a session until someone acts.**
   When the claim transaction gets SQLSTATE 28P01 (seen when another suite
   changed the shared role's password under a run), `preClaimAdmissionFailure`
   (apps/worker/src/activities/agent-turn/errors.ts) treats it as a
   non-retryable "blocked" outcome: `isDatabaseConnectionSqlState` covers
   08xxx, 53300 and 57P0x but not class 28. The session gets
   `admission_block = {reason: database_claim_rejected, sqlState: 28P01,
   retryPolicy: explicit_recheck}` and stays in `requires_action` with the
   turn `recovering`. In production this could happen during an app-role
   credential rotation. Recommendation: treat class 28 on connection
   establishment as retryable with backoff.
3. **`wait_timeout_after_failed_wait`: a wait whose tool call failed for
   the model still fires** (known finding; 11 times in 8101, 2 in 8203).
   An attempt calls `wait_for_input` (the wait is committed,
   `session.wait.started`) and is then interrupted; the recovered attempt
   sees the tool output "Tool execution was interrupted by worker_death;
   its side-effect outcome is unknown" (`isError`), so the model treats the
   wait as failed and replies. The wait belongs to the logical turn, so it
   still times out later and wakes a turn that replies again. A variant
   (8101, s483.15): the wait tool errored inside the same attempt
   ("Database transaction settlement failed") but its wait had committed.
   Seen on both engines in 8101. Example: seed 8203, session `648ff49f`,
   turn `c1c5ab51`, wake turn `3a320273`. Recommendation: recovery reports
   the committed wait's facts instead of "unknown", or a turn that
   completes without waiting cancels the wait it no longer owns.
4. **`once_due_before_saved`: a run-once task whose time passes before its
   schedule is registered never runs, although the API answered 201**
   (known finding; 49 in 8101, 54 in 8203, 1 in 601). The API saves the
   task row, then registers the schedule; under faults the create took tens
   of seconds (in 601 the schedule was registered 43 s after the row and
   30.5 s after the runAt). A new Postgres schedule starts with
   `processed_through = now`, and Temporal discards a nominal time before
   its scheduler starts, so the time is dropped on both engines: Temporal
   parity, not a regression of this PR. The API accepts any runAt.
   Recommendation: reject a runAt in the past at the API, or fire a
   never-fired run-once schedule whose time passed within the catch-up
   window.
5. **`completed_as_budget_exhausted`: a database error during the credit
   check before a model call completes the turn without a reply** (root
   cause found with seeds 941 and 942 on 1b32dc6; earlier reported as
   `completed_without_reply`: 8101 s709.5 on Temporal, 8203 s779.3 on
   Temporal and s1020.1 on Postgres, all during database faults). The
   message is never answered and the turn is marked completed, so nothing
   retries it. In 941 (session `0e1091d8`, turn `8cd3274e`, message s9.1)
   the harness reset every Postgres connection at 13:22:00.7; the turn,
   after its startup and before its first model call, ended at 13:22:01.4
   with `turn.completed {output: "", segmentLimit: "budget_exhausted",
   detail: "Database transaction settlement failed"}` and no model call; 942
   (turn `fe210d0c`, s11.1) is the same with the reset at 13:29:18. Cause:
   `ensureRunAllowedBetweenModelCalls`
   (apps/worker/src/activities/agent-turn/admission.ts) wraps every error
   from `ensureRunAllowed`, except an unreadable task usage limit, in
   `BudgetExhaustedError`, including a `DatabaseTransactionError` from a
   reset connection; failure settlement then completes the turn as a budget
   stop ("idle the session" path in failure-settlement.ts). The code is the
   shared agent-turn runtime from main, used by both engines; it is not part
   of this PR, so it is not changed here. Fix: convert only the limit and
   admission refusals that `ensureRunAllowed` throws (for example
   `AllowanceExhaustedError`, `SessionUsageLimitReachedError`,
   `TurnAdmissionRefusedError`) and rethrow database and connection errors,
   so the attempt is recovered and retried like any other claimed-attempt
   database failure.
   The harness now reports these turns as the known finding
   `completed_as_budget_exhausted` (`5cfb35aa60`). Repro: `bun
   test/fault-injection/run.ts --profile short --seed 941` (a `pg_reset` of
   every connection while a turn is between startup and its first model
   call); `--faults pg_reset` raises the rate.
6. **Lease losses during a database outage count against the
   worker-death budget** (by design; seen only in the outage-only stress
   run 501). Each outage longer than a lease makes the turn's worker lose
   its lease; after three, the turn fails `worker_death_redispatch_exhausted`
   although no worker died.
7. **Moves cannot settle while any process runs the global Postgres
   primary** (by design, docs/postgres-orchestrator.md §3.1); the harness
   counts a move as late only while it could settle.
8. **Log noise:** "Moving a scheduled task's schedule failed" was logged
   77k times in 8101 during handovers that later succeeded.
9. **`wait_timeout_after_recovered_wait`: a turn recovered after its wait
   was armed answers, and the wait still fires** (known finding; seed 921,
   short profile on 1b32dc6). The successful-call variant of finding 3. In
   session `6562ea45`, turn `d0663896` (message s5.2, a `wait` directive)
   called `wait_for_input`; the wait was committed (`session.wait.started`,
   tool output `waiting_for_input`, 10:06:21.4), and the worker (turn-1)
   was killed 0.8 s later, before the turn ended. Recovery re-ran the turn
   three times (`worker_death` each); attempt 4 called the model again from
   the committed history, which shows the wait as already started, so the
   model answered (`ACK s5.2`, 10:07:29.7) and the turn completed. The wait
   it had armed stayed set, timed out at 10:07:31.6 and woke turn
   `af408cf9`, which answered s5.2 a second time. Fencing held: each reply
   belongs to the attempt that was current when it was written. Cause: "the
   runtime ends the turn after this tool batch" is decided in memory by the
   attempt that ran the tool; a recovered attempt does not see that
   decision in the committed history and continues the model loop. This is
   in the agent-turn recovery path, not in the orchestrator engine, and
   applies to both engines. Fix (not small, not made here): a recovered
   attempt whose committed history ends in a successful `wait_for_input`
   ends the turn as the first attempt would have, or a turn that completes
   without waiting cancels the wait it armed. Repro: `bun
   test/fault-injection/run.ts --profile short --seed 921` reproduces the
   fault plan (a turn-worker kill right after a wait directive's tool call);
   the timing needs the kill inside the window between the committed wait
   and the end of the turn, so a replay does not always hit it. The kept
   database `fault_921_mxfyo2z1` had the full event history.

## Harness holes found and fixed

- Runs on the dev VM shared one Temporal namespace, and the engine's
  singleton workflows have fixed ids (`opengeni-session-workflow-wake-dispatcher`,
  the maintenance cadences). Run 8402 was stopped while its wake
  dispatcher had an activity pending on task queue `fault-8402`; run 8501
  then only signalled that open workflow (signalWithStart), which no worker
  polled, so from its first flip back to Temporal (minute 14) the wakes of
  Temporal-backed sessions were not dispatched (93 overdue outbox rows, one
  wait that never woke). A test-setup error, not an engine bug, with one
  production caveat: a deployment that changes `OPENGENI_TEMPORAL_TASK_QUEUE`
  while a singleton has an activity pending would stall the same way until
  that workflow is terminated. Fix (`10d4b0d8fb`, `0e5e4caf23`): each
  external-services run registers its own namespace and deletes it at the
  end (the compose mode in CI already gets a fresh Temporal). In 8501 the
  stale workflows were terminated at minute 42 and the backlog drained
  within two minutes.
- The settle check missed paused sessions and could pass with work still
  pending; it now waits for every session, turn, dispatch, job, timer and
  move to settle, with a bound.
- A failed run dropped its database; it is kept and named.
- An unhandled rejection or exception in any process is logged in full
  (`diagnostics-preload.ts`) and unexpected exits are counted.
- A dropped run-once time is judged against when its schedule was
  registered (`8d95cc8a9c`), and a scheduled run skipped because its queued
  turn was cancelled counts any later session cancel (`8292c63492`).
- W1's changes: a move to Postgres keeps `effective_at = 'infinity'` until
  every live process acknowledged it, so the stuck-work check counts it from
  its request (`b39c86ac83`). A turn that loses its lease now stops itself;
  no invariant required a zombie's late writes (zombie model calls are a
  statistic, and the network cut asserts that late writes are not
  accepted, not that there are any).
- A job whose create was retried after a lost answer kept the oldest task of
  that name and deleted the others. The oldest is the attempt whose answer
  was lost, and it can have its row saved without a registered schedule
  (`schedule_saved_at` null), so the harness deleted the task that actually
  ran and reported `job_never_ran` (seed 9101 s839.2 and 9102 s531.17 on
  9ca798ab46, 9102 s640.3 on the DBOS variant: each had
  `workload.job_duplicate_task_deleted` at the same instant). It now keeps
  the task the API answered for.

## Fixed after the review-fix head (a4c48fd19c)

- Finding 5 (`completed_as_budget_exhausted`) also caused every
  `timer_never_answered` of the 8 h long profile on 9ca798ab46 (9101 s82.9,
  s318.20, s884.2; 9102 s630.20): the timer fired, the wake turn started,
  its first model preparation hit a database error in the credit check and
  the turn completed with `detail: "Database transaction settlement failed"`
  and no reply. `ensureRunAllowedBetweenModelCalls` now wraps only refusals
  (allowance, task usage limit, admission refusal, host entitlement deny) as
  a budget stop and rethrows everything else, so a database error enters
  the claimed-attempt database recovery lane and the turn is retried. The
  classifier also checks the wake turn of a timer, and the kind now fails.
