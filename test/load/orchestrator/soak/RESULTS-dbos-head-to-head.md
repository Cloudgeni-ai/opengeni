# Head-to-head: pg-boss (A) vs DBOS Transact (B) job engine, Azure (2026-12-09/10)

Two Postgres-orchestrator designs, same Azure environment
(`rg-opengeni-pgorch-soak`, North Europe), same harness, same exerciser, same
load steps and the same chaos:

| | A: current design | B: DBOS variant |
|---|---|---|
| branch / head | `pgorch/postgres-orchestrator` `1b32dc6cc6` (PR #8574) | `pgorch/dbos-variant` `e5b355b93f` (`3cf3a676c1` + 2 build fixes, below) |
| images | `1b32dc6` | `e5b355b` (built on the dev VM with `images/build-and-push.sh`) |
| job engine | pg-boss (`opengeni_jobs`) | DBOS Transact 5.7.0 (`opengeni_dbos`, app version `opengeni-jobs-1`) |
| session coordinator, turns, user schedules | identical code | identical code |
| DBOS settings | – | none changed (builder defaults: pool ≤ 4 per worker, 2 in the API) |

## Verdict

- **Correctness:** no lost and no doubled turns on either design in any load
  level, soak block (all 27 workflow types), chaos run or cutover rehearsal.
  The 8-hour fault-injection profiles fail on both with the **same** failure
  kinds at similar counts (shared session-coordinator findings, not job-engine
  ones), see [Fault injection](#fault-injection-8-hours-8-processes).
- **Capacity:** both saturate at **2x (180 sessions)**; 1.5x (135 sessions) is
  the last healthy level for both. The bottleneck is the same for both:
  Postgres (D4ds_v5) memory at 99 % and CPU at 97 % from 1.5x.
- **Background jobs:** B is clearly slower to start a job and costs more
  Postgres work per job and while idle. API job start → handler p50/p95: A
  **7/24 ms**, B **401/601 ms** (burst); under the soak block A 41/324 ms, B
  788/4,491 ms. Per job run: A 9.8 statements / 14.8 KB WAL, B 31 statements /
  17.4 KB WAL. Idle engine statements: A 5.8/s, B 29.4/s.
- **Where B was better:** timer lateness (soak block p95 1.9 s vs 4.4 s; 2x
  p95 3.6 s vs 88.6 s), the 2x message → turn start tail (p95 13.2 s vs 29.4
  s), and the API survived Postgres crashes (A's API exits on an unhandled
  pg-boss rejection). B's 2x schedule fire lateness, though, was far worse
  (p50 136 s vs 2.9 s).
- **Review-fix head of A** (`pgorch/review-fixes-4way`, extra check): network
  cut passes on `9ca798ab46`, `000beb751f` and `a4c48fd19c`; the long profiles
  on `9ca798ab46` still fail, with 4 and 2 failing violations (A: 22 and 10),
  and no double execution.
- **Bugs:** B's images could not build and then crash-looped at startup; two
  packaging fixes on `pgorch/dbos-variant` (`54fe793cac`, `e5b355b93f`). No
  orchestration bug specific to either job engine was found.

## Side by side

Same method and tools for both. Latencies are p50/p95/p99 in ms. "Soak block"
= the soak exerciser alone at rate 1 with every workflow type, 30 min, 6 turn
workers, 7 nodes. "1x"/"1.5x" = load levels (loadgen, 600 s, no exerciser).

| metric | A (pg-boss) | B (DBOS) |
|---|---|---|
| lost turns (levels + soak + chaos + cutover, database) | 0 | 0 |
| doubled turns (database, completed twice) | 0 | 0 |
| message → turn start, 1x | 347 / 1,040 / 1,599 | 379 / 1,165 / 2,526 |
| message → turn start, 1.5x | 614 / 2,120 / 7,106 | 602 / 2,446 / 9,990 |
| message → turn start, soak block | 315 / 7,004 / 9,100 | 303 / 5,776 / 7,985 |
| cancel (pause → attempt quiesced), 1x | 473 / 1,451 / 1,956 | 592 / 1,591 / 2,224 |
| cancel, soak block | 356 / 2,805 / 2,827 | 323 / 2,073 / 2,585 |
| child → parent wake, soak block | 443 / 2,955 / 7,083 | 453 / 7,530 / 11,189 |
| timer lateness, 1x | 1,980 / 4,613 / 4,989 | 1,089 / 3,349 / 3,491 |
| timer lateness, soak block (`wait.minutes`) | 1,647 / 4,436 / 4,775 | 1,132 / 1,868 / 2,485 |
| schedule runAt → fired, 1x | 253 / 410 / 410 | 601 / 1,403 / 1,403 |
| schedule runAt → fired, 1.5x | 542 / 2,504 / 2,504 | 779 / 2,681 / 2,681 |
| schedule fire → turn start, soak block (all schedule types) | 14,623 / 36,019 / 41,498 | 12,625 / 33,636 / 36,514 |
| once-task nominal → turn start, soak block | 1,293 / 42,255 / 42,967 (n=5) | 1,170 / 18,497 / 32,236 (n=11) |
| API job start → handler, job burst (no other load) | **7 / 24 / 38** | **401 / 601 / 614** |
| API job start → handler, soak block (all job types) | 41 / 324 / 18,467 | 788 / 4,491 / 4,860 |
| Postgres CPU avg/max %, 1x | 55 / 89 | 59 / 91 |
| Postgres CPU avg/max %, soak block | 23.2 / 97.6 | 26.2 / 97.3 |
| connections avg/max, 1x | 138 / 162 | 158 / 186 |
| connections avg/max, soak block | 146 / 226 | 170 / 255 |
| connections, idle | 55 | 62 |
| commits/s, 1x / soak block / idle | 807 / 239 / 22.5 | 832 / 282 / 35.9 |
| rollbacks/s, soak block / idle | 0 / 0 | 7 / 4.0 |
| statements/s, 1x / soak block / idle | 4,705 / 1,248 / 36.4 | 4,817 / 1,423 / 97.2 |
| job-engine statements/s, soak block / idle | 12.1 / 5.75 | 65.3 / 29.4 |
| rows written/s, 1x / soak block / idle | 1,045 / 582 / 39.9 | 1,010 / 620 / 35.6 |
| WAL bytes/s, 1x / soak block / idle (server) | 1.11 M / 1.68 M / 124.6 k | 0.98 M / 1.16 M / 101.7 k |
| job-engine WAL bytes/s, soak block / idle | 9,712 / 548 | 12,285 / 139 |
| per job run (burst): statements / WAL bytes | 9.8 / 14,821 | 30.95 / 17,369 |
| recovery, turn worker killed mid-turn (kill → interrupted turns finished, p50/p95) | 65.2 s / 66.2 s | 61.1 s / 61.6 s |
| recovery, control worker killed mid-job (kill → job retried) | not measurable (below) | 2.6 s |
| recovery, Postgres restart (server back → turns flowing) | 37.5 s | 38.2 s |
| saturation point | 2x (180 sessions) | 2x (180 sessions) |
| cutover rehearsal (Temporal → Postgres, ROLLBACK=0) | 0 lost / 0 doubled / 300 of 300 fires | 0 lost / 0 doubled / 110 of 110 fires |
| 8 h fault injection, cutover seed 9101 | FAIL, 22 failing violations | FAIL, 28 failing violations |
| 8 h fault injection, moves + cutover seed 9102 | FAIL, 10 failing violations | FAIL, 12 failing violations |

Statements, commits, rows and WAL come from `pg_stat_database` /
`pg_stat_statements` snapshots around each window (`metrics/sql-rates.py`,
`metrics/engine-rates.py`, engine = statements touching `opengeni_jobs` or
`opengeni_dbos`); CPU, memory and connection avg/max from Azure Monitor
(1-minute grain). Per job "run" = one workflow start (pg-boss: all step jobs
of one `runId`; DBOS: one workflow).

## Environment and method

- AKS `pgorch-soak-aks` (system pool `Standard_D4s_v4`, scaled to 7 nodes for both
  designs' levels, soak blocks and chaos), Azure Database for PostgreSQL
  Flexible Server `Standard_D4ds_v5` (4 vCore, 16 GB, 128 GB), PG 17. Fake model
  server only, no real-model calls. Dev VM `pgorch-soak-dev`
  (`Standard_D16ds_v4`, 16 vCPU, 62 GB) for builds, drivers and fault injection.
- Each design on a **fresh application database** (`deploy/fresh-db.sh`;
  nothing dropped: A's databases are kept as `opengeni_h2ha`/`temporal_h2ha`,
  B's are `opengeni`/`temporal`, the void B attempt `*_h2hb0`), 40 tenants
  (`deploy/tenants.sh 40`), own soak ledger (`soak_h2h_a`, `soak_h2h_b`).
- Order per design (`soak/h2h.sh`, the same script and settings for both):
  1. **Cutover rehearsal** on the fresh database: deploy on Temporal, then
     `chaos/cutover.sh` with `ROLLBACK=0`, `ONCE_TASKS=40` (move every workspace
     to Postgres under load, job handover is where A and B differ).
  2. **Postgres-only** deploy (`OPENGENI_ORCHESTRATOR=postgres
     TEMPORAL_ENABLED=0`), 2 api + 2 control + 3 turn workers.
  3. **Idle window**, 600 s, only the product's own crons.
  4. **Soak block**: exerciser alone, rate 1, every workflow type, 30 min,
     6 turn workers; soak report and per-type job latency.
  5. `VACUUM ANALYZE`, then **load levels** 1x (90 sessions), 1.5x, 2x, 3x, 5x,
     600 s each, loadgen only (exerciser schedules paused), turn workers
     max(4, ceil(sessions × 0.9 / 24)) = 4 / 6 / 8; stop after the first
     saturated level (API errors, message → turn start p95 > 10 s, or
     Postgres refusing connections).
  6. **Chaos** with the exerciser back at rate 0.25 plus loadgen: kill a turn
     worker mid-turn, kill a control worker mid-job (a 50 + 50 index job burst
     right before the kill), Postgres restart (`chaos/run.sh`).
  7. **Job cost**: 600 s idle with engine-attributed statements, then a burst
     of 50 `knowledge.index` + 50 `document.index` jobs (`soak/h2h-jobcost.sh`).
- Method changes made on A before any B run and then applied to both: the
  first A attempts ran the exerciser under the levels; at rate 1 (and still at
  0.25) with 1x on top, Postgres hit 98–99 % memory and CPU and crash-restarted,
  so the exerciser runs alone in the soak block and the levels run without it.
  Void attempts are kept under `results/*-void-*` and are not in any table.
- B's first full attempt on `54fe793cac` is **void**: its API and workers
  crash-looped at startup (bug 2 below). B was rebuilt as `e5b355b` and rerun
  from a fresh database; every B number here is from `e5b355b`.
- Both runs were driven from the dev VM (`tmux`), same harness checkout.

## Load levels and saturation

| metric | 1x A | 1x B | 1.5x A | 1.5x B | 2x A | 2x B |
|---|---|---|---|---|---|---|
| turns | 1,522 | 1,510 | 1,888 | 1,832 | 1,439 | 1,696 |
| turns/s | 2.09 | 2.10 | 2.58 | 2.49 | 1.03 | 0.85 |
| client timeouts | 0 | 0 | 0 | 0 | 79 | 120 |
| API / stream errors | 0 | 0 | 0 | 0 | 592 / 0 | 1,011 / 46 |
| non-terminal turns in the database | 0 | 0 | 0 | 0 | 1* | 1* |
| doubled turns | 0 | 0 | 0 | 0 | 0 | 0 |
| double starts seen by the client | 0 | 0 | 0 | 0 | 40 | 0 |
| message → turn start | 347 / 1,040 / 1,599 | 379 / 1,165 / 2,526 | 614 / 2,120 / 7,106 | 602 / 2,446 / 9,990 | 1,678 / 29,446 / 109,735 | 1,093 / 13,151 / 17,884 |
| stop → quiesced | 473 / 1,451 / 1,956 | 592 / 1,591 / 2,224 | 942 / 3,783 / 4,916 | 931 / 3,057 / 5,968 | 2,076 / 12,201 / 12,941 | 2,307 / 13,115 / 16,671 |
| timer lateness | 1,980 / 4,613 / 4,989 | 1,089 / 3,349 / 3,491 | 1,671 / 4,487 / 4,835 | 1,031 / 3,217 / 4,119 | 3,185 / 88,625 / 93,605 | 949 / 3,578 / 3,777 |
| schedule runAt → fired | 253 / 410 / 410 | 601 / 1,403 / 1,403 | 542 / 2,504 / 2,504 | 779 / 2,681 / 2,681 | 2,882 / 69,273 / 69,273 | 136,188 / 354,654 / 354,654 |
| Postgres CPU avg/max % | 55 / 89 | 59 / 91 | 80 / 97 | 79 / 97.5 | 71 / 98 | 65 / 97.6 |
| Postgres memory max % | 80.3 | 78.7 | 99.25 | 99.25 | 99.66 | 99.64 |
| connections avg/max | 138 / 162 | 158 / 186 | 194 / 210 | 206 / 229 | 195 / 229 | 195 / 248 |
| Azure TPS max | 1,056 | 4,445 | 1,391 | 1,387 | 1,312 | 1,399 |
| commits/s | 807 | 832 | 1,011 | 978 | 555 | 427 |
| statements/s | 4,705 | 4,817 | 5,782 | 5,625 | 3,216 | 2,453 |
| rows written/s | 1,045 | 1,010 | 1,264 | 1,215 | 826 | 710 |
| WAL bytes/s | 1.11 M | 0.98 M | 1.37 M | 1.42 M | 1.25 M | 1.14 M |

- **Saturation: both at 2x (180 sessions).** At 2x both return API 503s
  (readiness fails its 2 s database check), throughput halves and p95 message →
  turn start passes 10 s. B stopped there (stop-on-saturation rule). A's
  earlier run went on to 3x, where Postgres went into crash recovery and the
  level was aborted (`results/H2H-A-3x-mt-pgcrash`).
- Within saturation B degraded differently: its turn-start and timer tails
  stayed much lower (p95 13.2 s vs 29.4 s; timers 3.6 s vs 88.6 s) while its
  schedule fires fell minutes behind (p50 136 s vs 2.9 s). A's client saw 40
  double turn starts (recovered attempts; none completed twice).
- \* One session per design (and one A turn in the void 1x/3x attempts) was
  left paused by the load generator, not lost: under saturation the loadgen's
  pause and its fallback resume raced (B `s13-t5`: both calls timed out
  client-side and the server applied the pause; A `s161-t10`: the resume (200)
  overtook a late pause). The turn stays `recovering` with
  `session.control.paused` and no resume. Harness fix in this commit
  (`loadgen/loadgen.ts`: wait for the pause call before the fallback resume,
  resume again if the pause timed out); the numbers above are from the
  unfixed loadgen. The client counted 8 lost turns at B 2x; the database shows
  1 non-terminal, the paused one.

## Soak block: every workflow type (rate 1, 30 min)

A 08:05:59–08:46:53, B 13:40:16–14:20:55 (2026-12-10, UTC). Lost / doubled is
checked per occurrence against the database. "Still running" are occurrences
whose end lies after the window (long turns, hour/day waits).

| type | A started / completed / still running | A failed / lost / double | B started / completed / still running | B failed / lost / double |
|---|---|---|---|---|
| archive.restore | 11 / 11 / 0 | 0 / 0 / 0 | 13 / 13 / 0 | 0 / 0 / 0 |
| cancel | 13 / 13 / 0 | 0 / 0 / 0 | 14 / 13 / 1 | 0 / 0 / 0 |
| child.session | 15 / 15 / 0 | 0 / 0 / 0 | 12 / 12 / 0 | 0 / 0 / 0 |
| document.index | 10 / 10 / 0 | 0 / 0 / 0 | 7 / 7 / 0 | 0 / 0 / 0 |
| goal.continuation | 12 / 12 / 0 | 0 / 0 / 0 | 15 / 15 / 0 | 0 / 0 / 0 |
| human.answered | 26 / 25 / 1 | 0 / 0 / 0 | 15 / 13 / 2 | 0 / 0 / 0 |
| human.expired | 7 / 4 / 3 | 0 / 0 / 0 | 15 / 10 / 5 | 0 / 0 / 0 |
| knowledge.index | 14 / 14 / 0 | 0 / 0 / 0 | 7 / 7 / 0 | 0 / 0 / 0 |
| recording | 4 / 4 / 0 | 0 / 0 / 0 | 6 / 5 / 1 | 0 / 0 / 0 |
| schedule.interval | 80 / 80 / 0 | 0 / 0 / 0 | 80 / 80 / 0 | 0 / 0 / 0 |
| schedule.once | 18 / 5 / 13 | 0 / 0 / 0 | 15 / 11 / 4 | 0 / 0 / 0 |
| schedule.overlap_buffer_one | 160 / 160 / 0 | 0 / 0 / 0 | 160 / 160 / 0 | 0 / 0 / 0 |
| schedule.overlap_skip | 160 / 160 / 0 | 0 / 0 / 0 | 160 / 160 / 0 | 0 / 0 / 0 |
| schedule.overlap_steer | 160 / 160 / 0 | 0 / 0 / 0 | 160 / 160 / 0 | 0 / 0 / 0 |
| schedule.pause | 43 / 43 / 0 | 0 / 0 / 0 | 40 / 40 / 0 | 0 / 0 / 0 |
| schedule.pause_resume | 160 / 160 / 0 | 0 / 0 / 0 | 120 / 120 / 0 | 0 / 0 / 0 |
| schedule.resume | – | – | 77 / 77 / 0 | 0 / 0 / 0 |
| title | 100 / 100 / 0 | 0 / 0 / 0 | 112 / 109 / 3 | 0 / 0 / 0 |
| turn.followup | 354 / 347 / 7 | 0 / 0 / 0 | 344 / 339 / 5 | 0 / 0 / 0 |
| turn.long | 35 / 29 / 6 | 0 / 0 / 0 | 24 / 19 / 5 | 0 / 0 / 0 |
| turn.plain | 110 / 110 / 0 | 0 / 0 / 0 | 120 / 117 / 3 | 0 / 0 / 0 |
| turn.sandbox | 56 / 55 / 1 | 0 / 0 / 0 | 68 / 68 / 0 | 0 / 0 / 0 |
| wait.days | 2 / 0 / 2 | 0 / 0 / 0 | 2 / 0 / 2 | 0 / 0 / 0 |
| wait.hours | 5 / 0 / 5 | 0 / 0 / 0 | 2 / 0 / 2 | 0 / 0 / 0 |
| wait.minutes | 43 / 36 / 7 | 0 / 0 / 0 | 36 / 23 / 13 | 0 / 0 / 0 |

`schedule.resume` on B is the exerciser resuming its stopped schedules at the
block start (B's block ran after the levels, which stop them); the
`pause_resume` split differs for the same reason. Not a design difference.

| metric (ms) | A p50 / p95 / p99 | B p50 / p95 / p99 |
|---|---|---|
| message → turn start (`dispatchMs`) | 315 / 7,004 / 9,100 | 303 / 5,776 / 7,985 |
| cancel → stopped | 356 / 2,805 / 2,827 | 323 / 2,073 / 2,585 |
| child → parent wake | 443 / 2,955 / 7,083 | 453 / 7,530 / 11,189 |
| timer lateness | 1,647 / 4,436 / 4,775 | 1,132 / 1,868 / 2,485 |
| timer wake → turn | 442 / 8,309 / 10,449 | 404 / 6,858 / 8,273 |
| schedule fire → turn start | 14,623 / 36,019 / 41,498 | 12,625 / 33,636 / 36,514 |
| once-task nominal → turn start | 1,293 / 42,255 / 42,967 | 1,170 / 18,497 / 32,236 |
| goal continuation delay | 1,355 / 4,493 / 6,333 | 1,546 / 12,650 / 16,940 |

### Background jobs: API job start → handler (`metrics/jobs.sh`)

Start = workflow start committed; handler = its first step starts (pg-boss:
first job of the run `started_on − created_on`; DBOS: first
`operation_outputs.started_at − created_at`). Delayed starts excluded.

| job type | A runs | A p50 / p95 / p99 | B runs | B p50 / p95 / p99 |
|---|---|---|---|---|
| all, soak block | 1,288 | 41 / 324 / 18,467 | 1,485 | 788 / 4,491 / 4,860 |
| scheduledTaskFire | 1,020 | 49 / 272 / 17,461 | 1,127 | 1,606 / 4,648 / 4,846 |
| sessionWorkflowWakeDispatcher | 183 | 25 / 391 / 23,268 | 287 | 308 / 832 / 16,929 |
| documentIndex | 10 | 9 / 5,970 / 9,771 | 7 | 281 / 1,022 / 1,191 |
| knowledgeIndexing | 23 | 4 / 245 / 5,698 | 13 | 394 / 739 / 748 |
| sessionArchiveRestore | 11 | 10 / 173 / 301 | 13 | 251 / 1,974 / 3,531 |
| recordingDeletion | 4 | 12 / 15 / 16 | 6 | 202 / 514 / 540 |
| all, burst (idle cluster) | 58 | 7 / 24 / 38 | 94 | 401 / 601 / 614 |
| documentIndex, burst | 50 | 8 / 18 / 24 | 50 | 254 / 528 / 588 |
| knowledgeIndexing, burst | 4 | 4 / 5 / 5 | 5 | 306 / 460 / 481 |

Retried 0 and unfinished 0 on both. A has a p99 tail of 17–23 s in the soak
block; B's p99 is lower but its p50 is 10–100× higher, and B's start latency
is the same order on an idle cluster (burst), so it is not caused by load. A's job numbers were
recomputed after the run with the fixed `metrics/jobs.sh` (the first version
only counted cron jobs on pg-boss; see harness bugs), directly from A's kept
database `opengeni_h2ha`.

### Builder's local expectations vs Azure

| claim (builder, PG 17, 4 vCPU) | Azure result |
|---|---|
| per job: A 2.8 statements / 3,090 WAL B, B 15.1 / 5,223 | per run: A 9.8 / 14,821, B 30.95 / 17,369. Statement ratio confirmed (B ≈ 3×); absolute WAL is higher on both and the WAL gap smaller (B ≈ 1.2×). B's burst mix includes 37 stray `scheduledTaskFire` runs (harness bug 1), so its per-run figure is not the same mix as A's. |
| idle statements/s: control A 4.1 vs B 16.6; turn A 0.5 vs B 15.1 | engine statements/s for the whole deployment (2 api, 2 control, 3 turn): A 5.75, B 29.4. Confirmed direction (≈ 5×). |
| API job start → handler p50/p95: A 8/14 ms, B 543/863 ms | A 7/24 ms, B 401/601 ms (burst). Confirmed. |
| control worker killed mid-step → retry: A 36 s, B 93 s | B 2.6 s (the killed worker's 2 `documentIndex` jobs retried 2.6 s after the kill); A not measurable here (its one in-flight job finished on a live worker). B's 93 s not reproduced on Azure. |
| B schedule fire p50 665–933 ms | B 601 ms (1x), 779 ms (1.5x); A 253 / 542 ms. Confirmed. |

## Chaos and recovery

Exerciser at rate 0.25 plus loadgen, 7 nodes (`chaos/run.sh`).

| scenario | metric | A | B |
|---|---|---|---|
| kill turn worker mid-turn | turns in flight on it / restarted / lost in DB | 49 / 15 / 0 | 37 / 2 / 0 |
| | recovery (kill → interrupted turns finished) p50 / p95 | 65.2 s / 66.2 s | 61.1 s / 61.6 s |
| | dispatch gap (no new turn starts) | 35.0 s | 19.3 s |
| | first turn start after kill | 0.7 s | 13.7 s |
| | duplicate final answers seen by client / completed twice in DB | 1 / 0 | 2 / 0 |
| kill control worker mid-job | turns restarted / lost | 0 / 0 | 0 / 0 |
| | dispatch gap | 25.3 s | 29.1 s |
| | first turn start after kill | 3.3 s | 1.6 s |
| | job recovery (kill → job retried) | not measurable: its only in-flight job finished on a live worker | 2 `documentIndex` jobs held by the killed worker, retried after 2.6 s |
| Postgres restart | server back after action | 64.9 s | 60.5 s |
| | recovery (server back → turns flowing) | 37.5 s | 38.2 s |
| | turns restarted / lost / doubled | 4 / 0 / 0 | 2 / 0 / 0 |
| | client errors | 3 × 503, 28 send timeouts, 159 stream | 10 × 503, 3 × 500, 156 stream |
| | pod restarts | API pods exited when Postgres crashed earlier (finding A1) | 0 |

Turn-worker recovery is bounded by the turn lease, identical code in both.

## Cutover rehearsal (Temporal → Postgres, ROLLBACK=0)

| | A (`H2H-A-CUT`) | B (`H2H-B-CUT`, e5b355b) |
|---|---|---|
| turns | 4,358 | 1,813 |
| lost / failed / doubled / client errors | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| schedule fires | 300 of 300, 0 missed, 0 doubled | 110 of 110, 0 missed, 0 doubled |
| Temporal drain check | 0 open after ≈ 223 s | 0 open within phase c |
| rollouts temporal-auto / temporal-true / postgres-true | 42 / 99 / 93 s | 26 / 73 / 76 s |

A's phase a ran 20 min against B's 4 min, hence A's higher counts. B's
migrations: DBOS schema present, no pg-boss schema, `1896_orchestrator_dbos`
applied. A workspace move out to Temporal and back is not possible in
Postgres-only mode; this rehearsal replaces it, on both designs.

## Fault injection (8 hours, 8 processes)

`test/fault-injection` long profile (`chaos-long`), on the dev VM, the same
harness for both (the variant's harness, pointed at each head), 8 h each,
seed 9101 = cutover, seed 9102 = workspace moves + cutover. Faults: kill,
pause, LISTEN reset, NOTIFY drop, Postgres latency / partition / reset /
outage, cutover flips, workspace moves (≈ 700–770 per run).

| run | messages | turns | faults | failing violations | completed_without_reply | reply_committed_twice | timer_never_answered | job_run_skipped | other | engine stuck work | unexpected exits |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A cutover | 19,727 | 20,799 | 773 | 22 | 13 | 6 | 1 | 2 | – | 0 | control-3 ×1, turn-1 ×2, turn-2 ×1 |
| A moves | 21,631 | 22,772 | 708 | 10 | 6 | 1 | 1 | 1 | reply_from_other_attempt 1 | 0 | none |
| B cutover | 19,413 | 20,450 | 770 | 28 | 13 | 9 | 1 | 3 | turn_failed 2 | 0 | none |
| B moves | 21,620 | 22,730 | 707 | 12 | 8 | 3 | 0 | 0 | job_never_ran 1 | 0 | none |

Known (accepted) findings, excluded above, at similar counts on both:
`rerun_after_committed_reply` (A 260 / 224, B 207 / 241),
`once_due_before_saved` (A 30 / 37, B 32 / 44), `wait_timeout_after_failed_wait`
(A 7 / 3, B 4 / 4).

All four runs **FAIL** the `no_lost_turn` and `no_double_execution`
invariants; `no_stuck_work` and `no_repair_without_fault` pass on all four.
The failing kinds are the same on both designs and live in the shared
session coordinator, not the job engine:

- `completed_without_reply` and `reply_committed_twice`: a turn interrupted
  around its reply commit (worker death, claimed-attempt database failure)
  completes without its reply, or a re-run commits a second one.
- `timer_never_answered` (1 per cutover run on both, 1 on A moves).
- `job_run_skipped` with `scheduled_update_cancelled`, and the orphaned once-task
  schedule registrations (A moves 18, B moves 12).
- B's `turn_failed` ×2 are `worker_death_redispatch_exhausted`: the
  redispatch budget ran out under clustered kills, a policy outcome.
- B's `job_never_ran` ×1 (moves run) and A's `reply_from_other_attempt` ×1
  each occurred once; neither repeats in the other seed.

Evidence: `summary.json`, `stuck-work.json` and `violations/` of every run
(and `netcut.json` of the network-cut runs) are archived in the harness state
directory (`fault-runs/h2h-fi-summaries.tgz`, not in git); the dev VM copies
were removed.

### Extra check: review-fix heads of A (`pgorch/review-fixes-4way`)

Not a third design; same harness and settings.

| head | network cut (`netcut.ts`, 3 iterations × short / long / zombie) | long profile, moves seed 9102 | long profile, cutover seed 9101 |
|---|---|---|---|
| `9ca798ab46` | PASS, 9 of 9, 0 violations | FAIL, 2 failing (`timer_never_answered` 1, `job_never_ran` 1); `no_double_execution` passes | FAIL, 4 failing (`timer_never_answered` 3, `job_never_ran` 1); `no_double_execution` passes |
| `000beb751f` | PASS, 9 of 9, 0 violations | – | – |
| `a4c48fd19c` (final) | PASS, 9 of 9, 0 violations | – | – |

Long runs on `9ca798ab46` (8 h each, same seeds as A and B): cutover 26,084
messages / 27,388 turns / 778 faults; moves 28,895 / 30,243 / 726. These
runs use the fault harness from that head, which is newer than the one used
for A and B. Against A on `1b32dc6`: 0 `reply_committed_twice`,
`job_run_skipped` and `reply_from_other_attempt`, and `no_double_execution`
now passes (A: 22 and 10 failing; now 4 and 2). `completed_without_reply` is
gone too, but turns ending as `completed_as_budget_exhausted` (20 / 13) are
now classified as known, so part of that drop is classification. No stuck
work and no unexpected process exits. Still failing:

- `timer_never_answered` (3 cutover, 1 moves): a timer message's turn
  completes but no turn answers after the timer (e.g. `s82.9`, wait 71 s).
  Also seen once per run on A and B.
- `job_never_ran` (1 each): a once scheduled task accepted by the API but
  never run; its `schedule_saved_at` stays null and its `runAt` was 13–17 s
  after the API answered. B's moves run had one too.

Known kinds new in that harness (excluded above): `completed_as_budget_exhausted`
(20 / 13) and `wait_timeout_after_recovered_wait` (5 / 5).

Network cut recovery on `a4c48fd19c` (median of 3): long-turn cut → lost
15.9 s, → redispatch 16.1 s, takeover 17.2 s, cut → completed 42.6 s; restore
→ fenced 7.6 s, → quiesced 13.6 s; short cut restore → completed 13.2 s.
The other two heads are within ±1 s.

### Follow-up: the last long-profile failures on `pgorch/review-fixes-4way` (2026-12-10/11)

The remaining failing kinds on `9ca798ab46` were root-caused from the
archived violations and timelines. Two were product bugs and two were harness
bugs. Four commits on top of `a4c48fd19c` were pushed as benyhh; the new head
is **`c047d5b92e`**.

| commit | kind | product or harness | cause and fix |
|---|---|---|---|
| `83fe771c68` | `timer_never_answered` | product | The timer's wake turn hit "Database transaction settlement failed" inside the between-model-calls credit check. `ensureRunAllowedBetweenModelCalls` turned every error into a budget stop, so the turn completed as `budget_exhausted` with no reply (9101: s82.9, s318.20, s884.2; 9102: s630.20). Now only the allowance, usage-limit, admission-refused and entitlement errors stop the turn; other errors go to the database recovery path. Two regression tests in `apps/worker/test/run-admission-concurrency.test.ts` fail on the base and pass after. |
| `43f703be0d` | `job_never_ran` | harness | When a create's outcome was unknown, the workload retried and then deduplicated by keeping the oldest task. That task never got its schedule registered (`schedule_saved_at` null; `workload.job_duplicate_task_deleted` at the same instant), and the task the API had answered for was the one deleted. Fix: keep the task the API answered for (`created.body.id`). The timer classifier also checks the wake turn now, and `completed_as_budget_exhausted` is no longer accepted as a known kind. |
| `f5962246ee` | `reply_from_other_attempt` (new on `43f703b`, 9102) | harness | A 32-bit model-call nonce collided once in 55,858 calls (`28b79fb3`: s1325.30 and s1541.10). Nonces are now 64-bit, and calls are matched by message key plus nonce. |
| `c047d5b92e` | `job_run_failed` (new on `f596224`, 9102: s108.12, s1859.21, s2967.6) | product | An existing-session scheduled run was admitted while its chat was live, and the person's cancel committed 0.1–0.9 s later (for example: run 03:46:20.047, cancel 03:46:20.253). `bind_scheduled_task_run_session` then raised 42501, which recovery maps to `scheduled_run_authority_proof_rejected`. The run failed, the blocker review told the owner their access had changed, and the task was paused. Fix: a chat cancelled before the bind, or found cancelled after a failed bind, settles the run as skipped `session_cancelled`. That is the same outcome as a cancel seen at admission. Regression test `apps/worker/test/scheduled-cancelled-target-race.test.ts` fails on `f5962246ee` and passes after. |

Same harness settings and seeds as above, on the dev VM. The long profiles
each ran 8 processes for 8 h.

| head | network cut | long, cutover seed 9101 | long, moves seed 9102 |
|---|---|---|---|
| `43f703be0d` | PASS, 9 of 9 | PASS, 0 failing (48,834 messages, 51,017 turns, 779 faults) | FAIL, 1 `reply_from_other_attempt` (nonce collision; fixed in `f596224`) |
| `f5962246ee` | – | PASS, 0 failing (49,282 / 51,467 / 780) | FAIL, 3 `job_run_failed` (cancel vs bind race; fixed in `c047d5b`) |
| **`c047d5b92e`** | **PASS, 9 of 9, 0 violations** | **PASS, 0 failing** (48,983 / 51,152 / 780; 2,800 jobs, 2,340 timer turns) | **PASS, 0 failing** (50,518 / 52,851 / 730; 88 workspace moves, 0 move failures) |

On `c047d5b92e`, all four invariants held in both long runs: no lost turn, no
double execution, no stuck work and no repair without a fault. Neither run
had stuck work after the faults, an engine stuck-work finding or an
unexpected process exit. Settling took 90 s after the cutover run's faults
and 68 s after the moves run's.

There were no `timer_never_answered`, `job_never_ran`,
`completed_as_budget_exhausted`, `reply_from_other_attempt` or
`job_run_failed` on any head from `43f703be0d` on.

These known findings remain (counts are cutover / moves):

- `rerun_after_committed_reply`: 142 / 145
- `once_due_before_saved`: 14 / 17
- `wait_timeout_after_recovered_wait`: 3 / 1
- `wait_timeout_after_failed_wait`: 1 / 1

The stuck-work checker's own query failed 17 / 26 times during database
faults, in line with earlier runs (11–32).

Network cut on `c047d5b92e` (3 cases each, min–max):

- Short cut: restore → completed 13.0–13.2 s.
- Long cut: lost 13.8–17.7 s, redispatch 13.9–17.9 s, takeover 15.1–18.7 s,
  cut → completed 40.4–43.9 s, restore → fenced 7.5–7.8 s, quiesced
  13.6–14.0 s.
- Zombie: lost 13.9–17.6 s, cut → completed 75–79 s, restore → fenced
  1.0–3.7 s, quiesced 3.0–7.9 s.

Tests on the `c047d5b92e` source, run on the dev VM against PostgreSQL:

- `packages/orchestrator`: 256 pass, 7 skip, 0 fail. The 7 skipped tests
  (the 1896 job-queue migration) need `OPENGENI_REQUIRE_REAL_DB=1`; run
  separately with it, they gave 7 pass.
- Worker: orchestrator, all 39 `scheduled*` tests and the admission tests,
  432 pass, 0 fail.
- API: orchestrator, `temporal-schedule-sync` and `scoped-credits`, 42 pass,
  0 fail.

Typecheck of `apps/worker` and `test/fault-injection`, and oxlint and oxfmt on
the changed files, are clean.

## Bugs and findings

### Fixed in B (`pgorch/dbos-variant`, pushed as benyhh)

1. **`54fe793cac`** build(runtime): leave DBOS's OTLP-only Winston requires
   unresolved in the server bundles. DBOS 5.7.0 requires `winston` lazily, only
   for OTLP export; `bun build` failed, so B's images could not be built.
2. **`e5b355b93f`** build(runtime): ship DBOS Transact as a package in the API
   and worker images. `packages/orchestrator/src/sql/jobs.ts` `dbosPg()` does
   `createRequire(import.meta.resolve("@dbos-inc/dbos-sdk"))("pg")`; the
   bundles inlined the SDK and the runtime closure did not ship it, so every API
   and worker that starts the Postgres engine (backend postgres, or temporal
   with drain) crash-looped with "Cannot find module '@dbos-inc/dbos-sdk'". Fix:
   SDK added to the package/API/worker runtime externals and to the `apps/api`
   and `apps/worker` dependencies, lockfile updated, test in
   `scripts/assemble-server-runtime.test.ts`. Verified by building and
   assembling on the dev VM and loading the SDK and its `pg.Pool` from the
   shipped closure; then the whole B run.

No DBOS setting was changed.

### A (recorded, not fixed here)

- **A1. API exits when Postgres crashes.** With Postgres in crash recovery
  (2026-12-09 19:08 and 21:05 UTC) A's API pods exited with
  `api_unhandled_rejection`: the API's pg-boss instance has no `error`
  listener. `pgorch/fault-injection` `e63c249` adds it; B had 0 pod restarts
  through its Postgres restart.
- **A2. Unexpected process exits under fault injection** (cutover seed:
  control-3 ×1, turn-1 ×2, turn-2 ×1); B had none on the same seed.

### Shared (both designs, from fault injection)

`completed_without_reply`, `reply_committed_twice`, `timer_never_answered`,
`job_run_skipped` (`scheduled_update_cancelled`) and orphaned once-task
schedule registrations, at similar counts on both: see the fault-injection
section.

### Harness bugs (fixed in this commit)

1. **Exerciser re-activated stopped schedules.** `pauseResume()` resumed
   `pause_resume` tasks that `soak/deploy.sh stop` had stopped, so 37 schedules
   kept firing after the stop. It contaminated B's job-cost run: its idle window
   (258 statements/s, 111 fires) and its burst (37 extra `scheduledTaskFire`
   runs). B's idle numbers above come from the clean `H2H-B-idle` window
   (0 fires); A's job-cost run was clean (5 fires). Fixed: skip `stopped`.
2. **`metrics/jobs.sh` counted only cron jobs on pg-boss.** On `1b32dc6` every
   start carries a `runId`; the query took "no runId" as "first job of a run".
   Fixed: a run's first job is its earliest job per `runId`. A's job latency
   was recomputed from its kept database.
3. **Loadgen fallback resume raced a late pause** (sessions left paused under
   saturation, above). Fixed after the runs.

## What could not be measured

- Workspace move out to Temporal and back in Postgres-only mode: not possible;
  one cutover rehearsal per design instead.
- A: control worker killed mid-job → job retried. In A's run the killed worker
  held one job that had already handed off, so nothing was retried.
- B's per-run job cost is from a burst with 37 stray schedule-fire runs mixed
  in (harness bug 1); its idle cost is from the clean idle window.
- The 10-hour overnight soak at rate 0.25 exists for A only (all 27 types, 0
  failed / lost / double); it happened because the driver sandbox restarted,
  not by design, and B has no counterpart.
- Levels above 2x: not run for B (stop-on-saturation); A's 3x aborted with a
  Postgres crash.

## Environment state and cost

**State at the end:** AKS `pgorch-soak-aks` Stopped (powerState `Stopped`,
provisioning `Succeeded`, system pool scaled back to 3 nodes before the stop)
and Postgres `pgorch-soak-pg` Stopped, both verified by ARM GET. Final stop
2026-12-10 14:44:38 UTC; Postgres was started once more 14:53:35–14:57:54 (no
AKS) to recompute A's job latency from its kept database and stopped again.
Nothing was deleted; the resource group stays. All databases are kept
(A: `opengeni_h2ha`, `temporal_h2ha`, `soak_h2h_a`; B: `opengeni`, `temporal`,
`soak_h2h_b`; void B attempt `*_h2hb0`; earlier A voids `*_h2hacut0`, and
Phase B's `*_soakb`). The dev VM is shared and was left running as found. After
the follow-up runs on `pgorch/review-fixes-4way` (to 2026-12-11 21:36 UTC), all
of this run's containers, networks, volumes and files on it (`h2h-*`,
`/w/h2h`) were removed.

**Actual cost (metered usage at list prices).** The subscription is a
Sponsorship (`Sponsored_2016-01-01`). For it:

- Cost Management returns no rows: HTTP 200 at subscription scope, 429 at
  resource-group scope.
- The Consumption usage-details API also returns no rows.

The Commerce `UsageAggregates` API does return the metered quantities
(hourly, with instance data). The rows for this resource group and its AKS
node group `MC_rg-opengeni-pgorch-soak_*` were priced with the Azure retail
price list. The Sponsorship credit pays list prices, so this is the
consumption charged against it. Usage lags by about a day; data was available
up to 2026-12-11 00:00 UTC.

| window (UTC) | AKS (nodes, disks, LB, IPs) | Postgres | dev VM (shared) | ACR, storage, Key Vault, Defender | total |
|---|---|---|---|---|---|
| head-to-head, 12-09 15:00 → 12-10 15:00 | 49.28 | 10.18 | 26.19 | 1.06 | **$86.70** |
| follow-up, 12-10 15:00 → 12-11 00:00 (AKS and Postgres stopped) | 0.45 | 0.21 | 6.62 | 0.54 | **$7.81** |

Without the shared dev VM, the head-to-head cost $60.51, against the $51
estimate below. The follow-up's
12-11 hours were not yet reported. At the metered dev VM rate ($0.74/hour) to
the end of the runs (21:36 UTC), they add about $16, nearly all of it the dev
VM, which other work shares.

**Estimate from run hours** (Phase B list prices: $1.44/hour with 3 system
nodes + 1 sandbox node + Postgres + LB + ACR; $0.241/hour per extra
`D4s_v4` node; ≈ $0.08/hour while stopped):

| window (UTC) | what ran | hours | $ |
|---|---|---|---|
| 12-09 15:49:30 → 12-10 09:56:49 | Postgres + AKS (A, then void B) | 18.1 | 26.0 |
| 12-10 10:05:24 → 14:44:38 | Postgres + AKS (B on e5b355b) | 4.65 | 6.7 |
| 12-10 14:53:35 → 14:57:54 | Postgres only ($0.42/hour) | 0.07 | 0.03 |
| 12-09 18:02 → 12-10 09:00, 12-10 ≈10:42 → 14:44 | 4 extra system nodes (7 in total) | ≈ 76 node-hours | 18.3 |
| stopped gaps | disks, storage, ACR | ≈ 0.2 | 0.02 |
| **total** | | | **≈ $51** |

Not included: the shared dev VM `pgorch-soak-dev` (`Standard_D16ds_v4`),
running throughout (builds, drivers, all fault-injection runs) and billed to
the same resource group (metered above). Real-model spend: $0 (fake model only).

## Reproduce

```sh
# per design, after the cutover rehearsal on a fresh database
IMAGE_TAG=1b32dc6 PREFIX=H2H-A SOAK_DB=soak_h2h_a SOAK_RUN=h2h-a soak/h2h.sh
IMAGE_TAG=e5b355b PREFIX=H2H-B SOAK_DB=soak_h2h_b SOAK_RUN=h2h-b soak/h2h.sh
PREFIX=H2H-B soak/h2h-jobcost.sh        # idle + 50/50 job burst
metrics/jobs.sh <outdir> <from> <to>      # job start → handler, either engine
metrics/h2h-table.py <results>/H2H-A-1x-mt <results>/H2H-B-1x-mt ...
```
