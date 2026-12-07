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

<!-- SUMMARY -->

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

<!-- LEVELS -->
