# Postgres orchestrator vs Temporal (Azure test environment, 2026-12-07)

Phase 2 of the harness work for the Postgres-native orchestrator. Same
environment, same load definition and same tooling as
`RESULTS-temporal-baseline.md`.

- **Image:** `2ee6992` = `2ee6992c6c48490a0a84a8693cd92a857d381ab4`, head of
  `pgorch/postgres-orchestrator` at 17:22Z. All runs below use it, on both
  backends. The baseline's Temporal numbers come from `a62bbfb`; the
  same-image Temporal rerun `T2-1x-mt` is the like-for-like reference at 1x.
- **Environment:** AKS 7 × Standard_D4s_v4, Azure Database for PostgreSQL
  Flexible Server 17 MO_Standard_E8ds_v5 with 512 GiB P20 storage, North
  Europe, resource group `rg-opengeni-pgorch-test`.
- **Models:** the fake model for all load and chaos. The only real-model
  calls are the check described below.

## Summary

- **Cutover rehearsal:** `docs/deployment.md`'s three phases, a rollback
  and a second forward cutover all ran under 1x load. Totals: 5,644 turns,
  0 lost, 0 duplicated, 0 client errors; 0 missed and 0 doubled scheduled
  fires; drains finished within 90–154 s. 17 turns failed during the run.
  The cause was an AKS CoreDNS replacement on the Temporal side, not the
  cutover.
- **Capacity:** the knee moves from 2x on Temporal to 3x on Postgres.
  - Peak throughput: 4.35 turns/s in the database at 3x, against 4.0 at
    Temporal's 2x.
  - At 1x, dispatch (message accepted → turn started) is 231 / 524 /
    765 ms (p50/p95/p99), against 389 / 831 / 1,056 ms for Temporal on
    the same image.
  - At 2x, dispatch is 320 / 872 / 1,267 ms, against 1,293 / 3,454 /
    4,661 ms.
- **What breaks first is the same on both backends:** the product's
  session-list NOTIFY triggers, which serialize commits on Postgres's
  NOTIFY lock. The Postgres engine itself adds no NOTIFY in hot
  transactions.
  - At 10x both backends time out at the API (60 s). Both lose nothing.
  - The cluster was never the bottleneck: 7 nodes were enough throughout.
- **Database load:** taking Temporal out of the shared database lowers it.
  - At 1x: 112 connections against 149, WAL 1.46 MB/s against 1.82, and
    no Temporal persistence writes (Temporal wrote 143k `executions`
    updates and 45k `history_node` inserts per 10 minutes).
  - At 2x: Postgres CPU 50% against 67%.
- **Timers and cancels are faster:**
  - human-input expiry 23 ms p50 against 100 ms
  - `wait_for_input` timers 1.3 s p50 against 2.2 s
  - cancel → stopped 250 ms p50 against 627 ms
- **One regression:** one-shot scheduled tasks fire about 2.5 s after
  `runAt`, against 0.4 s on Temporal. The cause is the 1 s schedule tick
  plus pg-boss's 2 s idle poll; see the product issues.
- **Chaos:** all eight scenarios ran with 0 lost, 0 double and 0 completed
  twice.
  - A dead turn worker's turns resume after 58.7 s (60 s lease), against
    122.7 s on Temporal.
  - A Postgres restart resumes turns 37 s after the restart call. The
    server itself took 66 s to come back, and no sends were rejected.
  - Cross-node pause stops the turn in 347 / 775 / 909 ms.
  - 300 timers fired with 0 missed.
  - A storm of 500 simultaneous wakes completed every turn.
- **Correctness everywhere:** every level, the rehearsal and every chaos
  scenario had 0 messages without a turn, 0 messages with two turns and 0
  turns completed twice.
- **Real-model check:** 3 of 3 turns on each backend on Claude Haiku 5.5
  (low effort), about $0.014 in total.

## Cutover rehearsal (CUT-1)

`chaos/cutover.sh` ran `docs/deployment.md`'s three phases, then a rollback
and a second forward cutover, from a live Temporal deployment. Load during
the whole rehearsal:

- 1x steady load: 90 sessions over 40 organizations, closed-loop turns,
  with timers (`wait_for_input`), human-input expiry and pause/cancel
- 10 interval scheduled tasks firing every minute
- the product's own background work (session storage maintenance, titles,
  wake dispatchers)

Every phase change is a `helm upgrade --wait` rolling deploy of all
workloads.

| Phase | What | Started (UTC) | Rollout |
|---|---|---|---|
| 0 | baseline on Temporal (drain auto) | 17:46:26 | 30 s |
| a | drain: backend temporal, `OPENGENI_ORCHESTRATOR_DRAIN=true` | 17:49:57 | 106 s |
| b | flip: backend postgres, drain true | 17:58:27 | 78 s |
| c | wait for the drain check (gauges + SQL from the doc) to read 0 | 17:59:45 | – |
| r | rollback: backend temporal, drain auto | 18:07:19 | 79 s |
| r2 | wait until Postgres owns nothing | 18:08:38 | – |
| f | forward again: backend postgres, drain true | 18:13:10 | 78 s |
| f2 | wait for the drain check to read 0 | 18:14:28 | – |
| end | stop load | 18:20:02 | – |

Drain times, measured from the end of each rollout:

- **First cutover:** the drain gauges went from 138 owned items to 0 in
  about 90 s (138 → 76 → 12 → 9 → 0; Prometheus, 18:01:15). The 144
  Temporal Schedules had been handed over by 18:00:35, within 50 s. The SQL
  drain check read 0 at its next sample.
- **Rollback:** Postgres owned nothing live 92 s after the rollout.
- **Second cutover:** gauges 119 → 45 → 12 → 9 → 6 → 3 → 0, zero after
  154 s; the SQL check read 0 after 124 s. The tail is the last few
  sessions' running turns finishing on Temporal before handover, one turn
  at a time.

Turns by phase (by creation time; DB `session_turns` and
`session_turn_attempts`):

| Phase | turns | completed | failed | lost (not terminal) | completed twice | retried attempts | ran on temporal / postgres / both | client 5xx/timeouts |
|---|---|---|---|---|---|---|---|---|
| 0 | 458 | 458 | 0 | 0 | 0 | 61 | 458 / 0 / 0 | 0 |
| a | 1451 | 1451 | 0 | 0 | 0 | 62 | 1451 / 0 / 0 | 0 |
| b | 215 | 215 | 0 | 0 | 0 | 12 | 132 / 82 / 1 | 0 |
| c | 1318 | 1318 | 0 | 0 | 0 | 72 | 0 / 1318 / 0 | 0 |
| r | 220 | 220 | 0 | 0 | 0 | 13 | 98 / 121 / 1 | 0 |
| r2 | 783 | 766 | **17** | 0 | 0 | 37 | 783 / 0 / 0 | 0 |
| f | 219 | 219 | 0 | 0 | 0 | 12 | 126 / 92 / 1 | 0 |
| f2 | 974 | 974 | 0 | 0 | 0 | 38 | 0 / 974 / 0 | 0 |
| end | 6 | 6 | 0 | 0 | 0 | 0 | 0 / 6 / 0 | 0 |

- 5,644 turns, 5,698 API calls, 0 client errors, 0 lost, 0 duplicated,
  0 completed twice, 0 messages without a turn.
- "both" = a turn whose attempts ran on both engines: one per flip, handed
  over mid-retry and completed once.
- **The 17 failed turns are not caused by the cutover.** They all failed
  with `MCP endpoint hostname was not found` between 18:10:32 and
  18:10:48, on Temporal, two minutes after the rollback finished. At
  18:10:25 AKS replaced its managed CoreDNS pods (the
  `coredns-autoscaler` logged a config change and new ReplicaSets came up).
  For about 16 s the turns' lookup of the internal MCP URL
  (`OPENGENI_MCP_INTERNAL_URL=http://opengeni-api:8000/...`) failed. See
  the product issues: one DNS miss fails the whole turn with no retry.

Scheduled tasks (10 tasks, every 60 s). Runs are matched to nominal times
through the producer key, which both engines derive from the nominal time
(`<schedule id>-workflow-<RFC 3339 nominal>`):

| Phase | nominal fires | fired | missed | doubled | fire delay p50 / p95 / p99 / max ms |
|---|---|---|---|---|---|
| 0 | 10 | 10 | 0 | 0 | 10433 / 18504 / 18504 / 18504 |
| a | 90 | 90 | 0 | 0 | 10381 / 18436 / 18590 / 18590 |
| b | 10 | 10 | 0 | 0 | 10276 / 19492 / 19492 / 19492 |
| c | 80 | 80 | 0 | 0 | 10475 / 19248 / 19418 / 19418 |
| r | 10 | 10 | 0 | 0 | 10477 / 18531 / 18531 / 18531 |
| r2 | 50 | 50 | 0 | 0 | 10364 / 18373 / 18641 / 18641 |
| f | 10 | 10 | 0 | 0 | 11713 / 18324 / 18324 / 18324 |
| f2 | 50 | 50 | 0 | 0 | 11446 / 19254 / 19262 / 19262 |

The 10–19 s fire delay is the same on both engines. It is the product's
start pacing (`reserveScheduledTaskStartSlot`), which staggers the 10 tasks
that share a nominal minute into separate start slots. It is not
orchestrator latency.

Background jobs completed in every phase:

- pg-boss queues `opengeni-control`, `opengeni-turn` and `__pgboss__send-it`
  on Postgres
- `scheduledTaskFireWorkflow`, `sessionStorageMaintenanceWorkflow`,
  `sessionTitleWorkflow` and the wake dispatchers on Temporal

At each flip, Temporal closed its `temporal-sys-scheduler-workflow`s as
terminated (status 5). That is the schedule handover; the Postgres engine
took over the same nominal times without a miss or a double.

Readiness:

- Every rollout showed only startup readiness failures of new pods: API
  `connection refused` once per pod, and turn workers returning 503 until
  ready (up to 9 probes per pod).
- No restarts or BackOff.
- 26 readiness timeouts on `opengeni-worker-control` predate the rehearsal
  (the 1x level before it).

Raw data: `$HARNESS_STATE_DIR/results/CUT-1/`, report
`chaos/cutover-report.py`.

## DST and schedule-calculation oracle

The Postgres engine computes schedule times itself, reimplementing
Temporal's scheduler (`packages/core/src/orchestrator/schedule-calculator.ts`).

- **Unit tests at 2ee6992:** 209 pass, including 121 DST cases.
- **Fixture regenerated against Temporal 1.31.0** (production's version,
  running in this cluster): `ListScheduleMatchingTimes` returned results
  identical to the committed fixture for all 177 cases, including the 41
  DST cases (Oslo and New York gaps and overlaps, leap day, windows and
  jitter-free intervals). Evidence: `$HARNESS_STATE_DIR/results/DST-oracle/`.

## Real-model check (Claude Haiku 5.5, low effort)

Three turns per backend through a workspace model connection to the Vercel
AI Gateway (`realmodel/check.sh`). The connection was revoked afterwards.

| Backend | turns completed | dispatch ms (turns 1 / 2 / 3) | first output ms | usage |
|---|---|---|---|---|
| Temporal (RM3-temporal) | 3 / 3 | 416 / 459 / 961 | 3866 / 2901 / 3814 | 7,147 micros |
| Postgres (RM3-postgres) | 3 / 3 | 371 / 268 / 304 | 4376 / 2997 / 3105 | 7,147 micros |

Total real-model spend: about **$0.014**. That is both sessions plus one
direct gateway probe of $0.0000032.

Four other keys failed before any spend:

- two Anthropic benchmark keys: 401
- the shared AI Gateway key: 401
- an OpenRouter key without credits: 402. The product correctly showed
  "waiting for API credits" and rechecked.

## Load levels, Postgres next to Temporal

Same load definition as the baseline. 1x = 90 concurrent sessions, the
higher of the two measured peaks: staging 81 running turns, production 47
(see `RESULTS-temporal-baseline.md` for the queries). Sessions are spread
over 40 organizations and run closed-loop turns of about 27 s, including
timers, human-input expiry, pause/cancel and one-shot scheduled tasks.

Runs and settings:

- `T-*` runs are the phase-1 Temporal baseline on `a62bbfb`. `T2-1x-mt`
  is Temporal on `2ee6992`, the same image as every `P-*` run.
- Each level ran for 600 s with a 60 s ramp (10x: 480 s), on the same
  cluster, database size and turn-worker counts as Temporal.
- Postgres mode had Temporal uninstalled (Postgres-only, doc step 5).

Cells are p50 / p95 / p99 in ms unless the row says otherwise.

**Two notes before the tables:**

- **The 3x level was run twice.** The first Postgres 3x run
  (`P-3x-mt-fakehang`) lost one of the two fake-model servers at 19:11Z.
  Its event loop wedged at 100% of a core: a harness bug in how its SSE
  stream handled disconnected clients. The streams on that server went
  silent until the product's 300 s stream watchdog recovered them, which
  made 99 sessions wait 150–190 s and caused 242 client timeouts.
  - Nothing was lost or duplicated.
  - The fake model was fixed: pull-based streams that cancel on
    disconnect, a liveness probe and 4 replicas. 3x was then rerun.
  - Only the rerun (`P-3x-mt`) is used below. `P-5x-mt` and `P-10x-mt`
    also ran with the fixed fake model.
- "Postgres engine" rows come from the engine's own histogram
  `opengeni_orchestrator_stage_seconds` (Prometheus quantiles over the
  run). The `loop_to_dispatch` p99 of 18–20 s at 1x–3x is the retried
  attempts (1–5% of turns): the loop's last wake was before the retry
  backoff. First dispatches are in the stage 4 row (DB, per turn).

Levels 1x and 2x:

| Metric | T-1x-mt | T2-1x-mt | P-1x-mt | T-2x-mt | P-2x-mt |
|---|---|---|---|---|---|
| Orchestrator | temporal | temporal | postgres | temporal | postgres |
| Sessions (concurrent) | 90 | 90 | 90 | 180 | 180 |
| Turn workers | 4 | 4 | 4 | 7 | 7 |
| Turns observed (outcomes) | 1551 {"completed": 1551} | 1578 {"completed": 1578} | 1613 {"completed": 1613} | 2786 {"completed": 2786} | 3133 {"completed": 3133} |
| Throughput, turns/s | 2.14 | 2.18 | 2.27 | 4.01 | 4.38 |
| DB: turns completed per second of run | 2.26 | 2.30 | 2.40 | 4.22 | 4.62 |
| API errors (5xx/429/timeouts) | 0 | 0 | 0 | 0 | 0 |
| API send_message | 234 / 480 / 758 | 183 / 392 / 514 | 151 / 315 / 405 | 1052 / 3048 / 4809 | 266 / 762 / 1161 |
| API create_session | 388 / 617 / 853 | 395 / 614 / 770 | 334 / 494 / 702 | 609 / 4797 / 7361 | 498 / 1128 / 1441 |
| API pause (control) | 112 / 305 / 465 | 102 / 272 / 519 | 88 / 181 / 213 | 491 / 1726 / 2030 | 151 / 495 / 664 |
| Message accepted → turn.started (dispatch, stages 2–5) | 479 / 1040 / 1323 | 389 / 831 / 1056 | 231 / 524 / 765 | 1293 / 3454 / 4661 | 320 / 872 / 1267 |
| Client send → turn.started received | 742 / 1405 / 1869 | 608 / 1114 / 1379 | 406 / 768 / 1020 | 2592 / 6153 / 8262 | 642 / 1528 / 2095 |
| Stage 1: client send → message accepted (API) | 242 / 493 / 758 | 190 / 429 / 594 | 155 / 354 / 461 | 1027 / 3072 / 5164 | 276 / 806 / 1205 |
| Stage 2 (wake latency): accepted → wake recorded in session loop | 76 / 160 / 234 | 68 / 111 / 164 | – | 311 / 1231 / 1449 | – |
| Stage 3a: accepted → loop task running | 106 / 220 / 336 | 96 / 183 / 218 | – | 483 / 1553 / 2213 | – |
| Stage 3b: accepted → loop found the work | 184 / 391 / 568 | 159 / 353 / 522 | – | 701 / 2668 / 2916 | – |
| Stage 4: accepted → turn dispatched to turn worker | 234 / 469 / 684 | 190 / 468 / 699 | 76 / 137 / 165 | 764 / 2821 / 3274 | 106 / 300 / 472 |
| Stage 5a: accepted → turn worker picked it up | 252 / 499 / 756 | 205 / 551 / 737 | 90 / 151 / 178 | 800 / 2987 / 3311 | 119 / 314 / 494 |
| Stage 5b: accepted → turn.started (claimed) | 576 / 916 / 1177 | 423 / 935 / 1056 | 224 / 508 / 740 | 1521 / 4288 / 5170 | 310 / 836 / 1217 |
| Stage 7: accepted → first model request (history sample) | 1145 / 2240 / 2811 | 962 / 1574 / 1949 | 639 / 1302 / 1854 | 2729 / 6930 / 9981 | 911 / 1933 / 2461 |
| Stage 7→8: first model request → first delta at client (incl. 1000 ms fake TTFB) | 1207 / 1594 / 1870 | 1152 / 1437 / 1657 | 1139 / 1406 / 1619 | 1632 / 2976 / 4853 | 1215 / 1581 / 1827 |
| Postgres engine: wake_to_loop (metric) | – | – | 20 / 48 / 84 | – | 19 / 80 / 98 |
| Postgres engine: loop_to_dispatch (metric) | – | – | 19 / 119 / 20523 | – | 20 / 139 / 18581 |
| Postgres engine: dispatch_to_start (metric) | – | – | 17 / 24 / 25 | – | 16 / 24 / 34 |
| Postgres engine: timer_lateness (metric) | – | – | 3 / 23 / 61 | – | 3 / 22 / 44 |
| Postgres engine: cancel_to_stop (metric) | – | – | 145 / 492 / 885 | – | 212 / 766 / 1076 |
| Postgres engine: takeover (metric) | – | – | – | – | – |
| turn.started → first model request (stages 6–7) | 555 / 1369 / 1928 | 439 / 1014 / 1449 | 395 / 946 / 1282 | 1338 / 3533 / 4895 | 562 / 1270 / 1680 |
| Time to first streamed event (client send → first delta) | 2581 / 3866 / 4568 | 2231 / 3151 / 3686 | 1964 / 2739 / 3215 | 5376 / 11030 / 13253 | 2401 / 3815 / 4482 |
| Timer lateness: wait_for_input fired | 1722 / 4771 / 5800 | 2178 / 8109 / 9103 | 1268 / 3737 / 4155 | 2219 / 5297 / 6244 | 844 / 3822 / 4161 |
| Timer lateness: next turn started | 2425 / 5301 / 6604 | 3086 / 8637 / 9654 | 1599 / 4228 / 5132 | 4113 / 7772 / 9626 | 1678 / 4392 / 4646 |
| Human-input expiry lateness | 126 / 190 / 282 | 100 / 198 / 362 | 23 / 34 / 35 | 338 / 792 / 1249 | 26 / 74 / 89 |
| Cancel (pause) → attempt stopped | 711 / 1134 / 1214 | 627 / 1196 / 1281 | 250 / 437 / 499 | 1292 / 3039 / 4074 | 364 / 1083 / 1565 |
| Scheduled task runAt → fired | 425 / 824 / 824 | 370 / 568 / 568 | 2492 / 2556 / 2556 | 942 / 1906 / 1906 | 1567 / 2404 / 2404 |
| Scheduled task runAt → turn.started | 1295 / 2289 / 2289 | 1113 / 1587 / 1587 | 2907 / 3039 / 3039 | 2570 / 6045 / 6045 | 2520 / 3367 / 3367 |
| DB: messages without a turn / double turns | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| DB: turns completed twice / retried attempts | 0 / 74 | 0 / 79 | 0 / 80 | 0 / 136 | 0 / 152 |
| Postgres CPU % (avg / max) | 28.08 / 43.16 | 26.66 / 45.70 | 25.77 / 36.75 | 66.67 / 96.53 | 50.40 / 81.90 |
| Postgres memory % (avg / max) | 38.87 / 41.67 | 37.29 / 41.23 | 37.97 / 40.12 | 43.88 / 48.09 | 44.50 / 48.61 |
| Postgres IOPS (avg / max) | 351.25 / 491 | 298.63 / 505 | 193.71 / 256 | 386.83 / 587 | 311.62 / 421 |
| Postgres disk IOPS consumed % (avg / max) | 11.75 / 17 | 12.20 / 20 | 4.17 / 9 | 11.20 / 20 | 8.00 / 15 |
| Postgres connections (avg / max) | 177.21 / 201 | 149.20 / 181 | 111.50 / 135 | 213.75 / 239 | 159.75 / 183 |
| Postgres tps (max) | 939.07 | 3412.50 | 4039.23 | 1704.73 | 2071.27 |
| WAL written, MB/s over the run (records/s) | – | 1.82 (7201) | 1.46 (5922) | – | 2.57 (11614) |
| Commits queued on NOTIFY lock (mean / max per sample) | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 5 | 0 / 1 |
| Sessions waiting on Lock:object (mean / max per sample) | – | – | – | 0 / 5 | 0 / 1 |
| API CPU cores (avg / max) | 0.89 / 1.19 | 0.68 / 1.22 | 0.75 / 0.96 | 1.54 / 1.91 | 1.31 / 1.70 |
| API memory GiB (avg / max) | 0.93 / 1.04 | 0.97 / 1.73 | 1.01 / 1.53 | 1.05 / 1.25 | 0.95 / 1.07 |
| Turn workers CPU cores (avg / max) | 2.31 / 3.19 | 1.73 / 2.87 | 2.09 / 2.77 | 4.38 / 5.54 | 3.91 / 5.14 |
| Turn workers memory GiB (avg / max) | 3.53 / 5.31 | 2.84 / 4.92 | 3.06 / 4.30 | 4.64 / 5.21 | 4.85 / 5.57 |
| Control worker CPU cores (avg / max) | 0.24 / 0.33 | 0.21 / 0.38 | 0.13 / 0.19 | 0.43 / 0.57 | 0.20 / 0.25 |
| Temporal history CPU cores (avg / max) | 0.69 / 0.91 | 0.55 / 0.88 | 0.03 / 0.03 | 1.14 / 1.38 | – |
| Temporal frontend CPU cores (avg / max) | 0.27 / 0.35 | 0.21 / 0.33 | 0.01 / 0.02 | 0.43 / 0.54 | – |

Levels 3x, 5x and 10x:

| Metric | T-3x-mt | P-3x-mt | P-5x-mt | T-10x-mt | P-10x-mt |
|---|---|---|---|---|---|
| Orchestrator | temporal | postgres | postgres | temporal | postgres |
| Sessions (concurrent) | 270 | 270 | 450 | 900 | 900 |
| Turn workers | 11 | 11 | 17 | 30 | 30 |
| Turns observed (outcomes) | 2445 {"completed": 2426, "timeout": 19} | 3004 {"completed": 3004} | 2573 {"completed": 2517, "timeout": 56} | 1576 {"completed": 1, "rejected": 1320, "timeout": 255} | 1582 {"completed": 11, "rejected": 1283, "timeout": 288} |
| Throughput, turns/s | 3.31 | 4.14 | 3.33 | 0 | 0.02 |
| DB: turns completed per second of run | 3.52 | 4.35 | 3.62 | 3.15 | 3.21 |
| API errors (5xx/429/timeouts) | 0 | 0 | 0 | 1986 | 1907 |
| API send_message | 4608 / 10143 / 13179 | 2175 / 5688 / 8369 | 4178 / 14924 / 20270 | 60001 / 60002 / 60003 | 60001 / 60002 / 60003 |
| API create_session | 1892 / 9105 / 9933 | 1282 / 6190 / 6727 | 13349 / 32555 / 34340 | 60001 / 60002 / 60002 | 60000 / 60002 / 60002 |
| API pause (control) | 2359 / 5323 / 6269 | 1227 / 3690 / 4387 | 4016 / 10088 / 13647 | 10 / 10 / 10 | – |
| Message accepted → turn.started (dispatch, stages 2–5) | 6481 / 11977 / 14718 | 3467 / 8641 / 11402 | 11007 / 19445 / 59633 | 13162 / 20690 / 21811 | 11816 / 25854 / 78469 |
| Client send → turn.started received | 12084 / 17529 / 20129 | 6332 / 12472 / 14338 | 16285 / 43576 / 62824 | 44641 / 186906 / 197140 | 51844 / 230759 / 234481 |
| Stage 1: client send → message accepted (API) | 4522 / 9886 / 12994 | 2156 / 5916 / 8254 | 4570 / 28783 / 32501 | 60001 / 60002 / 60003 | 60001 / 60002 / 60003 |
| Stage 2 (wake latency): accepted → wake recorded in session loop | 2088 / 3503 / 3876 | – | – | – | – |
| Stage 3a: accepted → loop task running | 2392 / 3723 / 4298 | – | – | – | – |
| Stage 3b: accepted → loop found the work | 2932 / 5954 / 7897 | – | – | – | – |
| Stage 4: accepted → turn dispatched to turn worker | 3145 / 6014 / 8652 | 1322 / 3557 / 6140 | 3352 / 15538 / 52859 | – | 66081 / 66081 / 66081 |
| Stage 5a: accepted → turn worker picked it up | 3335 / 6084 / 8901 | 1363 / 3659 / 6204 | 3468 / 15578 / 53004 | – | 66107 / 66107 / 66107 |
| Stage 5b: accepted → turn.started (claimed) | 7299 / 11126 / 15049 | 3506 / 8162 / 10144 | 10884 / 19253 / 59633 | – | 1933 / 1933 / 1933 |
| Stage 7: accepted → first model request (history sample) | 19567 / 32485 / 38735 | 12422 / 26171 / 31972 | 49955 / 67128 / 77302 | – | 3355 / 3355 / 3355 |
| Stage 7→8: first model request → first delta at client (incl. 1000 ms fake TTFB) | 7460 / 12707 / 14009 | 3847 / 8285 / 9349 | 8741 / 16317 / 21033 | 36460 / 116974 / 136961 | 17331 / 117529 / 122013 |
| Postgres engine: wake_to_loop (metric) | – | 48 / 967 / 2350 | 212 / 3595 / 5823 | – | 1135 / 23610 / 45971 |
| Postgres engine: loop_to_dispatch (metric) | – | 73 / 1277 / 18389 | 139 / 3207 / 11843 | – | 208 / 8672 / 49093 |
| Postgres engine: dispatch_to_start (metric) | – | 25 / 204 / 332 | 67 / 342 / 493 | – | 52 / 7043 / 19859 |
| Postgres engine: timer_lateness (metric) | – | 3 / 44 / 205 | 3 / 88 / 725 | – | 3 / 5 / 5 |
| Postgres engine: cancel_to_stop (metric) | – | 595 / 4851 / 8835 | 6986 / 24828 / 28966 | – | – |
| Postgres engine: takeover (metric) | – | – | – | – | 27143 / 56647 / 59329 |
| turn.started → first model request (stages 6–7) | 12283 / 26427 / 31584 | 7899 / 22323 / 27879 | 39270 / 56706 / 63949 | 17962 / 32371 / 37578 | 21860 / 49358 / 103950 |
| Time to first streamed event (client send → first delta) | 30752 / 46961 / 50940 | 18168 / 35236 / 41779 | 61923 / 94434 / 104249 | 58973 / 152741 / 167288 | 90059 / 198270 / 231943 |
| Timer lateness: wait_for_input fired | 3942 / 7101 / 9244 | 1950 / 4673 / 6390 | 2068 / 12972 / 18095 | – | 3777 / 3777 / 3777 |
| Timer lateness: next turn started | 12201 / 19856 / 21159 | 8384 / 13253 / 14966 | 14087 / 20744 / 24033 | – | – |
| Human-input expiry lateness | 717 / 1539 / 1644 | 158 / 468 / 594 | 197 / 1160 / 9379 | 564 / 564 / 564 | – |
| Cancel (pause) → attempt stopped | 5076 / 10886 / 14673 | 2354 / 8816 / 9946 | 11984 / 18344 / 23224 | – | – |
| Scheduled task runAt → fired | 2983 / 4436 / 4436 | 2312 / 3659 / 3659 | 2796 / 3686 / 3686 | – | 12027 / 30657 / 30657 |
| Scheduled task runAt → turn.started | 13661 / 22241 / 22241 | 8095 / 14958 / 14958 | 20577 / 25073 / 25073 | – | 82291 / 203048 / 203048 |
| DB: messages without a turn / double turns | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| DB: turns completed twice / retried attempts | 0 / 104 | 0 / 136 | 0 / 98 | 0 / 772 | 0 / 493 |
| Postgres CPU % (avg / max) | 58.20 / 98.78 | 78.92 / 99.11 | 82.46 / 99.38 | 52.67 / 98.74 | 89.95 / 99.19 |
| Postgres memory % (avg / max) | 44.78 / 53.09 | 49.34 / 54.24 | 55.61 / 62.41 | 49.92 / 70.32 | 64.87 / 76.04 |
| Postgres IOPS (avg / max) | 277.00 / 488 | 280.17 / 399 | 259.65 / 446 | 241.08 / 493 | 224.12 / 367 |
| Postgres disk IOPS consumed % (avg / max) | 11.81 / 20 | 8.25 / 15 | 8.29 / 14 | 11.04 / 20 | 6.00 / 9 |
| Postgres connections (avg / max) | 233.68 / 296 | 209.46 / 233 | 289.12 / 305 | 369.48 / 495 | 428.42 / 460 |
| Postgres tps (max) | 1568.90 | 2371.70 | 37000.53 | 1562.07 | 1272.77 |
| WAL written, MB/s over the run (records/s) | – | 2.87 (11687) | 3.20 (10299) | – | 3.52 (10393) |
| Commits queued on NOTIFY lock (mean / max per sample) | 40 / 82 | 33 / 94 | 119 / 159 | 223 / 298 | 214 / 295 |
| Sessions waiting on Lock:object (mean / max per sample) | 40 / 82 | 33 / 94 | 119 / 159 | 223 / 299 | 214 / 294 |
| API CPU cores (avg / max) | 1.02 / 1.85 | 1.31 / 1.87 | 1.12 / 1.77 | 0.31 / 1.19 | 0.67 / 1.35 |
| API memory GiB (avg / max) | 0.98 / 1.17 | 1.01 / 1.19 | 1.01 / 1.18 | 0.88 / 1.15 | 0.98 / 1.15 |
| Turn workers CPU cores (avg / max) | 3.05 / 5.88 | 4.34 / 6.79 | 4.25 / 8.09 | 2.62 / 7.39 | 4.07 / 8.72 |
| Turn workers memory GiB (avg / max) | 5.93 / 7.50 | 6.76 / 7.73 | 11.05 / 14.74 | 11.24 / 15.79 | 12.11 / 15.55 |
| Control worker CPU cores (avg / max) | 0.30 / 0.61 | 0.20 / 0.37 | 0.19 / 0.33 | 0.24 / 0.98 | 0.21 / 0.39 |
| Temporal history CPU cores (avg / max) | 0.93 / 1.65 | – | – | 0.94 / 1.91 | – |
| Temporal frontend CPU cores (avg / max) | 0.38 / 0.66 | – | – | 0.42 / 0.84 | – |

Footnote: the Azure Monitor "tps max" of 37,000 at P-5x is one 1-minute
sample; neighbouring samples are about 2,000. Treat it as a metric
artefact.

### What breaks first, and at which step

| Step | Temporal (baseline) | Postgres |
|---|---|---|
| 1x | Healthy. Dispatch 389 ms p50 (same image). | Healthy. Dispatch 231 ms p50, 40% less than Temporal on the same image. |
| 2x | Knee: 4.0 turns/s, dispatch 1.3 s p50 / 4.7 s p99. Postgres CPU 67% average, first commits queue on the NOTIFY lock. | Healthy: 4.4 turns/s, dispatch 320 ms p50 / 1.3 s p99. Postgres CPU 50% average. |
| 3x | Degraded: throughput falls to 3.3 turns/s, dispatch 6.5 s p50, Postgres CPU peaks at 99%, NOTIFY queue mean 40. | Throughput peak: 4.1 turns/s client-side, 4.35 in the DB. Dispatch 3.5 s p50 / 11.4 s p99. Postgres CPU 79% average, 99% peak, NOTIFY queue mean 33. |
| 5x | not run (already degraded at 3x) | Degraded: 3.3 turns/s, send_message 4.2 s p50, time to first event 62 s p50, 56 client turn timeouts (all completed later in the DB). NOTIFY queue mean 119. 0 API errors. |
| 10x | API requests time out at 60 s. DB completes 3.15 turns/s; 772 turns retried, 0 lost. | Same: API requests time out at 60 s. DB completes 3.13–3.21 turns/s; 493 turns retried; all 2,234 turns completed within 3 minutes after the run, 0 lost, 0 completed twice. |

- **First limit (both backends):** the commit-time NOTIFY lock taken by
  the product's session-list triggers (`sessions_list_update`,
  `session_turns_list_*`). At 10x, 268 sessions were waiting on it at once
  (`Lock:object` on `commit`). The Postgres engine itself sends its NOTIFYs
  after commit in batches (`packages/db/src/orchestrator-hints.ts`), so it
  does not add to that lock. The second limit is the lock manager, as in
  the baseline.
- **The Postgres backend moves the knee from 2x to 3x.** It removes the
  Temporal persistence load from the same database (no `executions`,
  `history_node` or `timer_tasks` writes; about 1,900–3,600
  Temporal-database calls/s at 1x–2x) and the per-turn Temporal round
  trips.
- **The cluster was not the bottleneck at any step:** a sample during 3x
  showed nodes at 21–61% CPU. AKS stayed at 7 nodes. The orchestrator breaks first
  through the database it shares with the product, so more nodes would not
  help.
- **At 10x the engine starts taking over session loops** (`takeover`
  27–59 s). Database stalls delay lease renewals beyond the 60 s lease,
  and another coordinator takes the session. This caused no double
  execution (0 turns completed twice, 0 duplicate final answers).

### Message → turn start in stages (Postgres), against staging and production

Stage sources in Postgres mode:

- **Stage 1:** the client.
- **Stages 2–3:** the engine histogram (`wake_to_loop`,
  `loop_to_dispatch`).
- **Stages 4–5a:** the dispatch row (`orchestrator_turn_dispatches.queued_at`
  / `started_at`, every follow-up turn, not a sample).
- **Stage 5b:** the `turn.started` event.
- **Stages 7–8:** the fake model and the client.

All stages except 1 are cumulative from "message accepted".

| Stage (p50 / p95 / p99 ms) | Temporal 1x (same image) | Postgres 1x | Postgres 2x | Postgres 3x |
|---|---|---|---|---|
| 1 API accepts the message (client send → accepted) | 190 / 429 / 594 | 155 / 354 / 461 | 276 / 806 / 1205 | 2156 / 5916 / 8254 |
| 2 wake reaches the session loop (engine `wake_to_loop`, per hop) | 68 / 111 / 164 (signal recorded) | 20 / 48 / 84 | 19 / 80 / 98 | 48 / 967 / 2350 |
| 3 loop picks up the work (engine `loop_to_dispatch`, per hop) | 159 / 353 / 522 (cumulative) | 19 / 119 / 20523* | 20 / 139 / 18581* | 73 / 1277 / 18389* |
| 4 turn dispatched to a turn worker (cumulative) | 190 / 468 / 699 | 76 / 137 / 165 | 106 / 300 / 472 | 1322 / 3557 / 6140 |
| 5a turn worker picks it up (cumulative) | 205 / 551 / 737 | 90 / 151 / 178 | 119 / 314 / 494 | 1363 / 3659 / 6204 |
| 5b turn.started (claimed, cumulative) | 389 / 831 / 1056 | 231 / 524 / 765 | 320 / 872 / 1267 | 3467 / 8641 / 11402 |
| 6–7 turn.started → first model request (no sandbox in this test) | 439 / 1014 / 1449 | 395 / 946 / 1282 | 562 / 1270 / 1680 | 7899 / 22323 / 27879 |
| 7→8 first model request → first delta at the client (incl. 1000 ms fake TTFB) | 1152 / 1437 / 1657 | 1139 / 1406 / 1619 | 1215 / 1581 / 1827 | 3847 / 8285 / 9349 |
| Time to first streamed event (client send → first delta) | 2231 / 3151 / 3686 | 1964 / 2739 / 3215 | 2401 / 3815 / 4482 | 18168 / 35236 / 41779 |

\* retried attempts; see the note above.

**Orchestration share (stages 1–5) at 1x, p50:**

- Postgres: 155 + 231 = **386 ms**, about 20% of the 1,964 ms time to
  first event.
- Temporal, same image: 190 + 389 = **579 ms**.
- The engine's own hops (wake → loop → dispatch → worker start) are about
  56 ms at p50 (20 + 19 + 17) and stay under 200 ms at p95 at 1x and 2x.
- The rest of 5b is the turn worker's claim and startup DB work, which is
  the same product code on both backends.

**Against what users see now** (read-only Grafana, 12 h window, from the
baseline):

- Production's `queue` milestone (durable queueing → turn started, the
  nearest signal to stages 2–5) is 755 / 986 / 1,574 ms.
- Staging's is 4.5 / 29.2 / 101 s.
- Postgres 1x here is 231 / 524 / 765 ms for the same span, and Temporal
  on the same image 389 / 831 / 1,056 ms. Production runs on different
  hardware and load, so compare the ratio, not the absolute values.

No stage lacks a signal in Postgres mode except stage 6 (sandbox, not
exercised: `sandboxBackend: none`; production has
`opengeni_turn_startup_phase_duration_seconds{phase="sandbox_establish"}`)
and stage 8's server side (the load generator measures it at the client).
The smallest additions are unchanged from the baseline: a server-side
first-delta histogram in the SSE route, and the worker identity on
`session_turn_attempts` (in Postgres mode the dispatch row already carries
`worker_lease_owner`).

### Postgres detail (same database, both backends)

| | Temporal 1x (T2) | Postgres 1x | Temporal 2x | Postgres 2x |
|---|---|---|---|---|
| Calls/s, top 60 statements in `opengeni` | 1,272 | 1,303 | 2,329 | 5,524 |
| Calls/s, top 60 statements in `temporal` | 1,900 | 0 | 3,579 | 0 |
| Orchestration rows written over the run | `executions` 143k updates, `current_executions` 145k updates, `history_node` 45k inserts, `timer_tasks` 41k inserts + 39k deletes | `orchestrator_sessions` 16k updates, `orchestrator_turn_dispatches` 1.8k inserts + 10k updates | `executions` 263k upd, `current_executions` 265k upd, `history_node` 78k ins, `timer_tasks` 71k ins + 67k del | `orchestrator_sessions` 31k upd, `orchestrator_turn_dispatches` 3.5k ins + 21k upd |
| WAL MB/s (records/s) | 1.82 (7,201) | 1.46 (5,922) | – | 2.57 (11,614) |
| Connections avg / max | 149 / 181 | 112 / 135 | 214 / 239 | 160 / 183 |
| pg-boss tables | – | not among the hot tables | – | not among the hot tables |

- **Autovacuum:** `orchestrator_sessions` and `orchestrator_turn_dispatches`
  were autovacuumed 12 times during the 2x run, with dead tuples staying
  at 6 and 298 respectively. No bloat build-up.
- **The 2x jump in `opengeni` calls/s** is one cheap statement,
  `getSessionAuthorizationFactsBatch` (3,009 calls/s, 0.11 ms mean, 0.34
  cores in total). At Temporal 3x it ran at about 250 calls/s and at
  Postgres 1x it was below the top 60. It is product code, not the
  orchestrator; its caller was not identified here.

## Chaos (Postgres)

`PREFIX=P-C chaos/run-all.sh` ran all eight scenarios one after another,
from 20:09:43 to 21:07:27 UTC, Postgres-only on `2ee6992`.

- **Probe:** the same as the Temporal baseline: 60 sessions over 40
  organizations with 60 s turns. `timers`, `cancel-cross-node` and
  `wake-storm` use their own probes (see `chaos/run.sh`).
- **Turn workers:** 17 (left from the 5x level). The Temporal chaos ran
  with 11, which does not change recovery times; those depend on timeouts.
- **Recovery:** from the action to the interrupted turn running again on
  another attempt.
- **Database columns:** messages without a turn / messages with several
  turns / turns completed twice. They were 0 in every scenario, as were
  duplicate final answers and non-terminal turns.

| Scenario | Turns in flight | Interrupted → resumed | Recovery p50 / p95 / max | DB lost / double / completed twice | Client-visible | Temporal baseline |
|---|---|---|---|---|---|---|
| kill-turn-worker (force-delete a worker-turns pod mid-turn) | 51 | 5 → 5 | **58.7 / 58.8 / 58.8 s** | 0 / 0 / 0 | No errors. Dispatch for other sessions 341 / 762 / 1,257 ms (p50/p95/p99) in the 2 minutes after, against 438 / 728 / 979 ms before. | 122.7 / 123.0 / 123.0 s (2-minute heartbeat timeout) |
| kill-control-worker (force-delete a worker-control pod mid-turn) | 53 | 0 (none needed) | – | 0 / 0 / 0 | No errors. Dispatch 337 / 566 / 682 ms after, against 409 / 648 / 781 ms before. | not run |
| network-drop (iptables DROP from one turn-worker pod to Postgres for 60 s) | 51 | 0 | – | 0 / 0 / 0 | No errors. Dispatch 353 / 536 / 699 ms after. See the limitation note below. | not run |
| pg-restart (Azure flexible server restart mid-turn) | 50 | 13 → 13 | **37.2 / 37.4 / 37.4 s** | 0 / 0 / 0 | Server back after 65.6 s (Azure). **0 `send_message` rejections.** 528 SSE stream errors (clients reconnect). Dispatch p95 2.8 s in the 2 minutes after. Longest gap with no turn starting: 20.7 s. 6 model first requests repeated (re-run attempts). | 26.3 / 27.1 / 27.1 s; server back after 55 s; 16 `send_message` 503s; 463 SSE errors; 7 model first requests repeated |
| rolling-deploy (`rollout restart` of api, worker-control and worker-turns under load) | 53 | 0 | – | 0 / 0 / 0 | No errors. Rollout took 193 s. Dispatch 361 / 654 / 717 ms during it, against 443 / 784 / 1,266 ms before. Draining pods finished their turns. | not run |
| cancel-cross-node (pause 40 sessions' running 60 s turns through an API pod on another node than the turn) | 40 sessions, 107 pauses | – | – | 0 / 0 / 0 | **Pause → attempt stopped 347 / 775 / 909 ms** (max 959, n=107), 0 not stopped. | not run (level runs: Temporal 1x cancel 627 / 1,196 / 1,281 ms) |
| timers (300 sessions, 70% `wait_for_input` 60 s timers, 30% human-input expiry) | 300 | – | – | 0 / 0 / 0 | **Timer lateness 1,364 / 4,701 / 5,463 ms** (max 5,562), 0 of 300 missed. Timer → next turn started 4,181 / 8,132 / 9,199 ms. Postgres CPU 51% average / 99% max. | not run (level runs: Temporal 1x 2,178 / 8,109 / 9,103 ms) |
| wake-storm (500 idle sessions all sent a message within the same moment) | 500 | – | – | 0 / 0 / 0 | All 500 turns completed. **Message → turn start 21.1 / 45.9 / 46.9 s** (max 48.4). Client send → first delta 78.5 / 94.2 / 95.2 s. Postgres CPU 99% max; 101 commits waiting on the NOTIFY lock in a sample. | not run |

- **Dead-worker recovery halves:** 58.7 s against Temporal's 122.7 s.
  This is the 60 s turn lease (`OPENGENI_ORCHESTRATOR_TURN_LEASE_MS`):
  another worker takes the turn once the lease expires. A shorter lease
  with more frequent renewals would cut it further, at the cost of more
  lease-renewal writes.
- **The ~41 s "dispatch gap"** in the pod-kill, network-drop and
  rolling-deploy rows is not a stall. It is the probe's closed-loop
  rhythm: 60 s turns and 2 s think time leave gaps with no new turn start
  anywhere. The first turn start after each action came within 128–645 ms.
- **Postgres restart:** turns resume 11 s later than on Temporal (37.2 s
  against 26.3 s), while the server took 10 s longer to come back (65.6 s
  against 55 s). That makes the engine's own recovery after the database
  returns about the same on both backends. Sends were not rejected this
  time (0 against 16 503s).
- **Wake storm:** 500 simultaneous wakes are 5.5 times the 1x concurrency.
  The 17 turn workers have 459 turn slots, so a tail waits for capacity.
  Most of the wait is the database: commits queue on the product's
  session-list NOTIFY lock, the same first limit as the load levels.
  Engine metric during the storm: `wake_to_loop` 0.98 / 12.2 / 26.4 s,
  `loop_to_dispatch` 0.18 / 2.3 / 4.7 s, `dispatch_to_start` 0.07 / 2.6 /
  4.6 s.
- **Network-drop limitation:** the probe cannot attribute turns to pods.
  The chosen pod (`pick_pod` takes the first running pod) logged no turn
  activity during the drop and started new turns at once after it healed.
  The run shows that a 60 s partition of one turn worker caused no failed,
  lost or doubled turn. It does not show how a turn that is mid-stream on
  the partitioned pod recovers. To get that, pick the pod from a running
  turn's `orchestrator_turn_dispatches.worker_lease_owner`.

Raw data: `$HARNESS_STATE_DIR/results/P-C-<scenario>/` (`chaos.md`,
`action.json`, SQL snapshots, Azure Monitor, Prometheus, wait events).

## Product issues found in phase 2

Issues 1–9 of `RESULTS-temporal-baseline.md` still apply. Issue 5 (the
2-minute dead-worker recovery) is halved by the Postgres engine's 60 s
lease. Issue 7 (503s on a database restart) did not recur in Postgres mode.
No product code was changed.

1. **One DNS miss fails a whole turn.** The 17 failed turns in the
   rehearsal (phase r2) came from a 16 s CoreDNS replacement by AKS.
   - The turn's lookup of `OPENGENI_MCP_INTERNAL_URL`
     (`http://opengeni-api:8000/...`) returned "MCP endpoint hostname was
     not found" and the turn failed at once.
   - Fix: retry transient resolution and connect errors (`ENOTFOUND`,
     `EAI_AGAIN`, `ECONNREFUSED`) on the internal MCP endpoint with
     backoff for a few seconds before failing the turn.
   - This is independent of the orchestrator.
2. **The same failures carry `recoveryHint: "user"`.** That points the
   user at their own setup for a platform-side failure. They should be
   classed as platform/transient, so the product offers a retry.
3. **One-shot scheduled tasks are about 2 s later on Postgres.**
   - runAt → fired: 2,492 / 2,556 ms (p50/p95) at 1x, against 370 /
     568 ms on Temporal.
   - Cause: the 1 s schedule tick, followed by pg-boss's 2 s idle poll
     (`jobs/runtime.ts`) before the fire job is picked up.
   - Fix: poke the local pg-boss worker (or NOTIFY after commit) when a
     due job is enqueued, or lower the poll interval for the
     schedule-fire queue.
   - Interval schedules are unaffected: both engines show the same 10–19 s
     start pacing from `reserveScheduledTaskStartSlot`.
4. **No API load shedding** (as in the baseline). At 10x, requests on both
   backends hang until the client's 60 s timeout instead of failing fast
   with 429/503. Under such stalls, Postgres-mode session loops are also
   taken over after lease expiry (27–59 s), which stays correct but adds
   work.
5. **`OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` is not set** by the
   `azure-managed` runtime-values generator. Creating a workspace
   connection (needed for the real-model check) then fails. The harness
   generates the key into its private state and passes it in.
6. **That failure is reported as 503 "unclassified".** It hides the actual
   cause, a missing encryption key in the configuration. It should be a
   clear configuration error.
7. **Completed Temporal hook pods stay behind after uninstalling.** The
   Temporal chart's schema/setup job pods remain after `helm uninstall`
   in the Postgres-only step. They are harmless, but the doc's
   Postgres-only step could tell operators to delete them.
8. **A 300 s stream watchdog is the only guard against a silent model
   stream.** When a model server stops sending without closing the
   connection, the turn waits 300 s. This was seen with the harness's
   wedged fake model. A shorter idle timeout between deltas (for example
   60 s) would recover sooner.
9. **The `getSessionAuthorizationFactsBatch` call rate is high.** It ran
   at 3,009 calls/s at Postgres 2x (0.11 ms each, about 0.34 cores in
   total), against about 250 calls/s at Temporal 3x. It is cheap but
   worth finding the caller, since it scales faster than turns.

## Environment state and cost log

**State after phase 2:**

- AKS `pgorch-test-aks`: stop requested at 21:08:18Z, Stopped by
  21:10:05Z.
- Postgres `pgorch-test-pg`: stop requested at 21:08:18Z, Stopped by
  21:10:25Z.
  - Azure restarts a stopped flexible server automatically after 7 days.
    Stop it again, or delete the RG, if it is still unused then.
- Kept: ACR `pgorchtestacr`, the storage accounts, the Key Vault and the
  resource group.
- The last deployed state is Postgres-only on `2ee6992`; the Temporal
  databases are kept.

**Cost:** hours × North Europe pay-as-you-go list price (Azure Retail
Prices API). Node rows include the P10 OS disk ($19.71/month). Postgres
storage is $0.1265/GB-month.

| item | window (UTC, 2026-12-07) | unit-hours | $/unit-hour | cost $ |
|---|---|---|---|---|
| AKS nodes D4s_v4 ×3 | 10:47:27–11:52:58 | 3.28 | 0.2410 | 0.79 |
| AKS nodes D4s_v4 ×7 | 11:52:58–21:10:05 | 65.00 | 0.2410 | 15.66 |
| AKS Standard LB + egress public IP | 10:47:27–21:10:05 | 10.38 | 0.0300 | 0.31 |
| PG GP_Standard_D4ds_v5 | 10:47:25–12:27:29 | 1.67 | 0.3950 | 0.66 |
| PG MO_Standard_E8ds_v5 | 12:27:29–21:10:25 | 8.72 | 1.1120 | 9.69 |
| PG storage 128 GiB | 10:47:25–14:09:55 | 3.38 | 0.0222 | 0.07 |
| PG storage 512 GiB | 14:09:55–21:10:25 | 7.01 | 0.0887 | 0.62 |
| ACR Standard | 10:47:26–21:10:25 | 10.38 | 0.0278 | 0.29 |
| **Total while running** | | | | **28.10** |

- **While stopped:** about $3.50/day for 512 GiB Postgres storage, ACR
  Standard, the load balancer and the public IP. Storage accounts and the
  Key Vault cost cents.
- **Real-model spend:** about $0.014.
- **Billable resources:**

| resource | type / SKU | created (UTC) | stopped / scaled (UTC) | deleted |
|---|---|---|---|---|
| pgorch-test-aks | AKS, Free control plane, Standard_D4s_v4 nodes | 10:47:27 (3 nodes) | 3 → 7 nodes 11:52:58; stopped 21:10:05 | no |
| pgorch-test-pg | PostgreSQL Flexible Server 17 | 10:47:25 (GP_Standard_D4ds_v5, 128 GiB) | E8ds_v5 12:27:29; 512 GiB 14:09:55; stopped 21:10:25 | no |
| pgorchtestacr | ACR Standard (the module hardcodes Standard) | 10:47:26 | – | kept |
| pgorchtesttfstate | Storage Standard_LRS (Terraform state) | 10:45:05 | – | kept |
| pgorchtestfiles | Storage Standard_LRS (Opengeni files) | 10:47:25 | – | kept |
| pgorchtestkv | Key Vault standard (no secrets) | 10:47:25 | – | kept |
| pgorch-test-aks-egress-ip | Public IP Standard static | 10:47:25 | – | kept |
| AKS load balancer (MC_ resource group) | Standard LB | about 10:50 | – | kept (with the cluster) |
