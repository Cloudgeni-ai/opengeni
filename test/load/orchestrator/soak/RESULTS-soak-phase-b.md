# Soak Phase B: mixed mode, per-workspace engine moves (PR #8574)

Run label `soak-b`, from 2026-12-08 13:16:44 UTC. Same environment as Phase A
(`RESULTS-soak-temporal-baseline.md`): `rg-opengeni-pgorch-soak`, AKS 3 ×
D4s_v4 + sandbox pool, flexible server GP D4ds_v5, fake model only.

Status: **done** (2026-12-08 13:16 → 2026-12-09 15:03 UTC, over five heads:
24e6813, 81bbc2b, 4afdcca, 603c37a and the final 1b32dc6). After that the
exerciser ran at `SOAK_RATE=0.2` until the AKS cluster and the Postgres server
were stopped (see "Stopped environment and restart"), on the orchestrator's
instruction to keep the environment for a DBOS-variant head-to-head.

## Exit criteria

| criterion | result |
|---|---|
| every workflow type exercised many times | **met.** 52,908 occurrences of 29 types over 25.8 h. Every workflow type ran on both engines: from 2 (`schedule.calendar_tz` on Postgres, `wait.days` 1 + 1 fired) up to 17,301 (`turn.followup`). Account deletion is not coverable in this deployment (finding 4). |
| 0 lost and 0 double turns | **met.** 0 double and 0 lost. 52,717 completed, 74 still running at the cut (long timers). 117 failed, all inside the 01:26:34–01:35 operator outage (finding 10): every one is a request that never reached the API (no endpoints), and no accepted work was lost. 43 of them were first recorded as "lost" or "failed (create 0)" and reclassified with `detail.cause` after checking `apiStatus 0`. The model-ledger invariant (one request per directive step) held throughout. |
| every stuck-work repair root-caused | **met, trivially.** The checker found no stuck work and made no repair on any kind, across 5 heads and 1,153 one-minute samples; all 160 `stuck_work_total` series stayed at 0. |
| no regression of Postgres workspaces against Temporal | **met on the final heads.** On 603c37a, Postgres is equal or faster on every orchestration measure (table below). The two regressions the soak found on the way were fixed in the PR: job pickup (finding 1, 81bbc2b) and parked-timer lateness (finding 7, 603c37a). Open, not a latency regression: move-settle time on large workspaces (findings 9, fixed, and 12, open). |
| multi-day timers completed at least once | **met.** The matched 24-hour `wait.days` timers fired at 14:31:00 on 2026-12-09 on both engines: Postgres 3.4 s and Temporal 1.3 s after the deadline, one wake each, 0 double. Both crossed four rolling upgrades (81bbc2b, 4afdcca, 603c37a, plus the 14:06 redeploy), and the Postgres one crossed moves of its workspace. 31 more `wait.days` timers (up to 2026-12-11) were still waiting when the environment stopped. |
| moves out and back in under load | **met.** 17 recorded moves (8 out, 9 in) under load on 5 heads, including 2 cycles on the final head's predecessor 603c37a and 1 on the final head 1b32dc6. Every move settled and every occurrence spanning a move completed. |
| rolling redeploy mid-soak | **met.** One same-image rolling redeploy (14:06 on 12-08) and four rolling upgrades under load (81bbc2b, 4afdcca, 603c37a, 1b32dc6). 0 failed occurrences across any of them, except the 603c37a outage the operator caused (finding 10). |

Product findings reported to the lead: 1 (fixed), 7 (fixed), 8 (chart docs),
9 (fixed), 12 (open, scaling). Outages the operator caused: finding 10.

## Deployment

| | |
|---|---|
| Head | from 13:11: `24e68134a5184fc6f936e809324e7af039ba2e3d`, tag `24e6813`; from 16:19: `81bbc2b85ace2f59cf122ccaffbeeabdac7bb48f`, tag `81bbc2b` (pgorch/postgres-orchestrator; job-start wake fix, schedule DST/catch-up alignment with main #8640, slimming, main d28199fb); from 21:36: `4afdccaf91272f8eb87344607e43d8fbf846ca23`, tag `4afdcca` (81bbc2b plus the round-4 review fixes: process registry and move acknowledgement, listed-only peek fence, engine connection pool, new alerts, `1899_orchestrator_processes`); from 01:33 on 12-09: **`603c37a919594781c42799085d719094a1948f78`**, tag `603c37a` (parked-timer lookahead, paged settle scan, column-limited grant, `moves_seen`) — images `api`, `worker`, `web`, `sandbox` |
| Rolled out | 13:11–13:14 UTC with `IMAGE_TAG=24e6813 SOURCE_REF=24e68134a5… deploy/deploy.sh` (rolling, over the Phase A 17d7fec pods, exerciser running); 16:19–16:21 UTC with `IMAGE_TAG=81bbc2b SOURCE_REF=81bbc2b85a… deploy/deploy.sh`, same way; 21:36–21:38 UTC with `IMAGE_TAG=4afdcca SOURCE_REF=4afdccaf91… deploy/deploy.sh`, same way |
| Mode | `OPENGENI_ORCHESTRATOR` unset (Temporal default), `OPENGENI_ORCHESTRATOR_DRAIN` unset (auto) on every process |
| Postgres workspaces | `lt-tenant-000` (edf28a66…) and `lt-tenant-001` (dfe17eea…), moved with the PR's `scripts/operator/orchestrator-workspace-engine.ts` (`soak/engine.sh`, run on the build host); the other 6 tenants stay on Temporal |
| Exerciser | `SOAK_RUN=soak-b SOAK_RATE=1 ENGINE_SQL=default SOAK_PG_WORKSPACES=lt-tenant-000,lt-tenant-001 STUCK_PROMQL='sum(max by (kind) (opengeni_orchestrator_stuck_work))' soak/deploy.sh`; every occurrence records the engine at its start and at its end |
| Migrations | 24e6813 applied `1886_orchestrator_sessions` … `1889_orchestrator_workspace_engines` (old ordinals) on the Phase A database. Before the 81bbc2b rollout (16:18:45 UTC), as the lead instructed and **in this test database only**, the four `schema_migrations` rows were renamed to the PR's new ordinals (1886→1895, 1887→1896, 1888→1897, 1889→1898; `APPLY=1 soak/rename-migrations.sh`, one transaction); the rollout then applied main's new `1886_connection_oauth_client` and `1894_scheduled_task_fire_state` normally (16:19:42) |

## Timeline (UTC, 2026-12-08)

| time | event |
|---|---|
| 13:11–13:14 | rolling deploy 17d7fec → 24e6813 under load (Temporal everywhere) |
| 13:16:44 | exerciser redeployed as `soak-b` with the Postgres cohort and engine tracking |
| 13:16:50 | move 1: `lt-tenant-000` → postgres (effective 13:18:08.9, settled 13:23:34) |
| 13:22:35 | move 2: `lt-tenant-001` → postgres (effective 13:23:54.9, settled 13:30:30) |
| 13:31:05 | cycle 1 out: `lt-tenant-001` → temporal (settled 13:36:01) |
| 13:56:33 | cycle 1 back in: `lt-tenant-001` → postgres (settled 14:04:17) |
| 14:06:15 | rolling redeploy of API, control workers, turn workers and web (`soak/rollout.sh`, 44 s; old turn-worker pods drained their running turns) |
| 14:12:43 | cycle 2 out: `lt-tenant-001` → temporal (settled 14:15:22) |
| 14:24:53 | cycle 2 back in: `lt-tenant-001` → postgres (settled 14:29:36) |
| 14:30 | two matched 24-hour timers started (`wait.days`, one per engine, due 2026-12-09 14:30) |
| 15:33:08 | cycle 3 out: `lt-tenant-000` → temporal (settled 15:39:38) |
| 15:50:04 | cycle 3 back in: `lt-tenant-000` → postgres (settled 15:55:21) |
| 16:18:45 | test-database-only rename of the four PR `schema_migrations` rows to 1895–1898 |
| 16:19–16:21 | rolling upgrade 24e6813 → 81bbc2b under load (migrations hook, then workloads; runtime Secret changed, second rolling restart); exerciser redeployed 16:22:41 with the same Phase B settings |
| 16:22–16:53 | document-indexing re-measure on 81bbc2b (finding 1) |
| 21:36–21:38 | rolling upgrade 81bbc2b → 4afdcca under load: `1899_orchestrator_processes` applied 21:37:25, then the workloads, then a second rolling restart for the changed runtime Secret. 0 failed or lost occurrences across it; one cancel occurrence was flagged double by the exerciser and reclassified (finding 6) |
| 21:55:34, 21:59:51 | exerciser redeployed (samples the new alert gauges; cancel double rule fixed, finding 6) |
| 21:56:51 | cycle 4 out on 4afdcca: `lt-tenant-001` → temporal (settled ≤ 22:04:33) |
| 22:34:59 | cycle 4 back in on 4afdcca: `lt-tenant-001` → postgres through the new process acknowledgement (effective 22:35:07.8, settled 22:55:56.7) |
| 22:34 | in-cluster move journal started (`soak/move-journal.sh`, `loadtest-tools` pod, table `move_journal`) |
| 23:22:58 | cycle 5 out on 4afdcca: `lt-tenant-000` → temporal (settled 23:28:26.8) |
| 23:24–23:28 | document-indexing re-measure on 4afdcca (finding 1) |
| 23:29:43 | cycle 5 back in on 4afdcca: `lt-tenant-000` → postgres (effective 23:29:51.2, settled 23:52:26.8) |
| 01:26:32 (12-09) | hand-applied the 603c37a in-place differences of 1898/1899 before the rollout: every 4afdcca pod went unready (finding 10) |
| 01:33:26–01:36:39 | rolling upgrade 4afdcca → **603c37a** (no new migration files; second rolling restart for the runtime Secret) |
| 01:46:33 | cycle 7 out on 603c37a: `lt-tenant-001` → temporal (settled 01:51:43.7) |
| 01:52:05 | cycle 7 back in on 603c37a: `lt-tenant-001` → postgres (effective 01:52:12.7, settled 01:59:13.8) |
| 01:53:48 | timer re-measure: 24 one-off 90 s `wait.minutes` timers, 12 Postgres (`lt-tenant-000`), 12 Temporal (`lt-tenant-003`) |
| 02:02:27 | cycle 8 out on 603c37a: `lt-tenant-000` → temporal (settled 02:06:43.7) |
| 08:24:49 | cycle 8 back in on 603c37a: `lt-tenant-000` → postgres (effective 08:25:01.2) |
| 14:31:00 | the matched 24-hour timers fire on both engines (Postgres +3.4 s, Temporal +1.3 s) |
| 14:39:06–14:41:39 | rolling upgrade 603c37a → **1b32dc6** under load (no migration or grant change; second rolling restart for the runtime Secret). 0 failed occurrences |
| 14:42:04 | timer re-measure on 1b32dc6: 24 one-off 90 s timers, 12 per engine |
| 14:42:06 | cycle 9 out on 1b32dc6: `lt-tenant-001` → temporal (settled 14:53:20, finding 12) |
| 14:54:25 | cycle 9 back in on 1b32dc6: `lt-tenant-001` → postgres (effective 14:54:34, settled 15:00:15.8) |
| 15:03:24 | exerciser redeployed at `SOAK_RATE=0.2` |

## Moves under load (`engine.move` occurrences)

switch = move command → ENGINE_SQL reports the new engine (moving in waits
for the 75 s `effective_at`); settle = move command → row `settled` (or the
`temporal` row deleted). In-flight counts are the workspace's queued or
running turns, open waits, pending human-input requests and active schedules.

| start | workspace | move | switch (s) | settle (s) | in flight before | in flight after | result |
|---|---|---|---|---|---|---|---|
| 13:16:50 | lt-tenant-000 | temporal → postgres | 80.6 | 403.4 | 8 turns, 1 wait, 0 HI, 12 sched | 9, 3, 0, 12 | settled |
| 13:22:35 | lt-tenant-001 | temporal → postgres | 81.9 | 474.9 | 2, 5, 1, 12 | 2, 6, 3, 12 | settled |
| 13:31:05 | lt-tenant-001 | postgres → temporal | 5.4 | 295.5 | 2, 7, 2, 12 | 4, 8, 1, 12 | settled |
| 13:56:33 | lt-tenant-001 | temporal → postgres | 81.1 | 463.1 | 3, 7, 0, 12 | 3, 8, 0, 12 | settled |
| 14:12:43 | lt-tenant-001 | postgres → temporal | 4.7 | 158.4 | 3, 8, 0, 14 | 2, 8, 0, 14 | settled |
| 14:24:53 | lt-tenant-001 | temporal → postgres | 79.1 | 281.9 | 4, 8, 1, 15 | 3, 6, 0, 15 | settled |
| 15:33:08 | lt-tenant-000 | postgres → temporal | 5.4 | 388.5 | 7, 5, 0, 13 | 4, 5, 1, 12 | settled |
| 15:50:04 | lt-tenant-000 | temporal → postgres | 80.5 | 315.6 | 7, 3, 1, 15 | 4, 4, 0, 14 | settled |
| 21:56:51 | lt-tenant-001 | postgres → temporal (4afdcca) | 4.3 | ≤ 462 ¹ | 2, 5, 0, 12 | – | settled |
| 22:34:59 | lt-tenant-001 | temporal → postgres (4afdcca) | 7.9 ² | 1,256.8 ³ | – | – | settled |
| 23:22:58 | lt-tenant-000 | postgres → temporal (4afdcca) | 4.1 | 330.2 | 6, 4, 1, 13 | 5, 4, 1, 13 | settled |
| 23:29:43 | lt-tenant-000 | temporal → postgres (4afdcca) | 8.2 ² | 1,363.8 ³ | 7, 6, 1, 13 | – | settled |
| 01:46:33 | lt-tenant-001 | postgres → temporal (603c37a) | 4.2 | 311.5 | 3, 9, 1, 16 | 5, 10, 0, 14 | settled |
| 01:52:05 | lt-tenant-001 | temporal → postgres (603c37a) | 7.1 ² | 421 after effective (430.9) ⁴ | 4, 10, 0, 14 | 4, 10, 0, 13 | settled |
| 02:02:27 | lt-tenant-000 | postgres → temporal (603c37a) | 3.8 | 260.9 | 5, 5, 0, 14 | 4, 5, 0, 14 | settled |
| 08:24:49 | lt-tenant-000 | temporal → postgres (603c37a) | 12.5 ² | 265.2 (253 after effective) | 3, 6, 1, 12 | 9, 5, 2, 12 | settled |
| 14:42:06 | lt-tenant-001 | postgres → temporal (1b32dc6) | 4.2 | 676.8 ⁵ | 3, 14, 1, 13 | 4, 14, 0, 13 | settled |
| 14:54:25 | lt-tenant-001 | temporal → postgres (1b32dc6) | 9.3 ² | 354.9 (341 after effective) | 3, 15, 0, 14 | 4, 17, 0, 14 | settled |

¹ The local watcher was lost to a restart of the machine running it. The
last Postgres-owned session flipped at 22:04:33 (`orchestrator_sessions.updated_at`)
and the settled row was gone before 22:32. Since 22:34, moves are also
journalled in-cluster (`soak/move-journal.sh`).
² On 4afdcca a move into Postgres takes effect once every live process has
acknowledged it in the process registry, not after a fixed 75 s. `status`
right after the move printed `effective=waiting` and listed all 7 live
processes (api ×2, control ×2, turn ×3, each `release=4afdcca drain=auto
engine=running`, seen 6–29 s ago). The move became effective after about
8 s.
³ Much longer than the moves in on 24e6813 (282–475 s): finding 9. Work
routed to Postgres from `effective_at` (8 s after the move), and nothing was
lost or doubled; only the moving → settled bookkeeping took longer. The
settle times come from the in-cluster journal, because the local watchers
recorded them late or not at all.
⁴ On 603c37a (paged settle scan, finding 9 fixed) the scan is no longer
the bound. The last Temporal loops of `lt-tenant-001` at `effective_at`
belonged to three sessions running 7-minute streamed turns (the existing-chat
overlap schedules). The last of them, session 0dab145e, ran turn e5f70edb
from 01:51:43 to 01:58:45; its Temporal run closed at 01:58:45, and the
sweep beat at 01:59:13 settled the move. The Temporal runs of the other two
closed at 01:53:10 and 01:55:04. A move in therefore settles one beat after
the longest turn that was running on Temporal at `effective_at` finishes,
as documented ("a busy session hands over when idle"). The scan itself took
at most one or two beats. Work routed to Postgres from `effective_at`
throughout.
⁵ Finding 12: the move out had 1,147 Postgres-owned sessions to hand back
(`status`: 1,147 → 594 → 244 left), and the rollback sweep hands back one
page of 50 per 30 s beat.

On the move out of `lt-tenant-000` on 4afdcca, `status` printed `left on
Postgres: 654 sessions, 7 turns, 71 schedules, 4 jobs (3 delayed, the first
at 2026-12-08T23:23:04.071Z)`, the delayed-jobs line the new head adds. The
move settled 330 s later with no job lost.

Occurrences that spanned a move (GROUP=move: engine at start > engine at
end) all completed: e.g. `turn.followup` temporal>postgres 3/3,
`turn.long` temporal>postgres 1/1, `human.expired` postgres>temporal 1/1,
`schedule.once` postgres>temporal 1/1, `archive.restore` temporal>postgres
1/1. Day-long timers started on Temporal in `lt-tenant-001` before the moves
went through two hand-overs each way while waiting.

## Per-engine comparison (13:17–14:30 UTC, completed occurrences, ms)

`postgres` = occurrences in the Postgres workspaces that started and ended on
the Postgres engine; `temporal` = the six Temporal workspaces (plus the
Postgres workspaces while rolled back). p50 / p95 / p99.

| metric | postgres (n) | temporal (n) | Phase A Temporal |
|---|---|---|---|
| message → turn start (dispatch) | 281 / 633 / 1,341 (316) | 378 / 737 / 2,097 (1,034) | 362 / 764 / 1,659 |
| API accept (send message) | 262 / 431 / 927 | 274 / 526 / 1,617 | 258 / 492 / 1,218 |
| turn start → first model request | 392 / 4,793 / 5,422 | 409 / 4,804 / 5,309 | 377 / 4,750 / 5,191 |
| time to first streamed event | 2,138 / 6,987 / 7,942 | 2,238 / 7,111 / 8,001 | 2,145 / 6,993 / 7,835 |
| timer lateness (`wait.minutes`) | 3,199 / 6,037 / 6,568 (11) | 3,065 / 7,119 / 7,418 (49) | 3,100 / 8,400 / 8,700 |
| wake → turn start | 405 / 678 / 860 | 512 / 1,055 / 4,007 | 501 / 834 / 2,133 |
| human-input expiry lateness | 330 / 570 / 576 (6) | 106 / 275 / 330 (11) | 94 / 124 / 268 |
| answer/expiry → resumed turn | 241 / 405 / 452 (15) | 316 / 488 / 1,063 (57) | 305 / 649 / 1,456 |
| cancel → stopped | 319 / 485 / 537 (8) | 606 / 794 / 911 (30) | 638 / 784 / 827 |
| child dispatch | 389 / 479 / 488 (6) | 434 / 557 / 995 (25) | |
| child result → parent wake | 429 / 586 / 601 (6) | 725 / 898 / 991 (25) | 700 / 1,006 / 1,358 |
| goal continuation delay | 1,188 / 1,254 / 1,262 (5) | 1,295 / 1,872 / 2,377 (16) | 1,250 / 1,550 / 2,100 |
| schedule fire delay (all kinds, incl. per-account pacing) | 3,504 / 8,673 / 9,831 (84) | 4,097 / 9,449 / 10,250 (387) | 4,100 / 9,200 / 9,800 |
| one-shot schedule → turn start | 764 / 6,284 / 8,154 (7) | 935 / 1,281 / 9,326 (22) | |
| archive → content archived | 13,606 (4) | 13,278 (12) | 13,300 |
| restore | 4,450 (4) | 4,461 (12) | 4,400 |
| knowledge index (5 s check granularity) | 6,079 (2) | 6,861 (24) | 6,400 |
| **document index** | **712 / 1,076 (6)** | **100 / 221 (18)** | 93 / 182 / 259 |
| title | 12,180 / 19,399 (33) | 11,779 / 21,273 (264) | |

The product's own stage histogram for the Postgres engine
(`opengeni_orchestrator_stage_seconds`, p50 / p95): wake → loop 9 / 23 ms,
settle → loop 16 / 24 ms, loop → dispatch 21 / 46 ms, dispatch → turn
worker start 11 / 24 ms, cancel → stop 76 / 98 ms.

### Per-engine comparison on 81bbc2b (16:23–21:36 UTC, 313 minutes)

Same method. Load offered: 35 running turns on average (48 max), 0.52
turn starts/s, 9,665 turns. In every type, 0 occurrences failed, were lost
or ran double (`SOAK_RUN=soak-b GROUP=engine soak/report.sh
2026-12-08T16:23:00Z 2026-12-08T21:36:00Z`).

| metric (ms, p50 / p95 / p99) | postgres (n) | temporal (n) |
|---|---|---|
| message → turn start (dispatch) | 265 / 578 / 1,590 (1,708) | 355 / 705 / 1,813 (3,884) |
| API accept (send message) | 242 / 446 / 1,410 | 245 / 445 / 1,254 |
| time to first streamed event | 2,165 / 7,096 / 8,149 | 2,174 / 7,086 / 8,260 |
| turn start → first model request | 399 / 4,829 / 5,563 | 398 / 4,772 / 5,099 |
| timer lateness (`wait.minutes`, `wait.hours`) | 2,839 / 7,989 / 8,632 (102) | 2,964 / 8,527 / 9,016 (243) |
| wake → turn start | 394 / 754 / 1,564 | 485 / 917 / 2,930 |
| **human-input expiry lateness** | **416 / 722 / 833 (20)** | **90 / 116 / 161 (63)** |
| answer/expiry → resumed turn | 214 / 449 / 989 (70) | 301 / 597 / 1,109 (224) |
| cancel → stopped | 301 / 527 / 1,737 (47) | 612 / 881 / 1,258 (112) |
| child dispatch | 311 / 452 / 696 (38) | 396 / 800 / 1,841 (135) |
| child result → parent wake | 420 / 600 / 707 | 702 / 1,265 / 3,383 |
| goal continuation delay | 1,131 / 2,267 / 3,138 (30) | 1,243 / 1,649 / 2,648 (93) |
| schedule fire delay (all kinds, incl. per-account pacing) | 3,313 / 8,824 / 9,855 (583) | 4,003 / 9,307 / 10,494 (1,750) |
| one-shot schedule nominal → turn start | 696 / 970 / 5,687 (44) | 906 / 1,458 / 3,089 (131) |
| document index (exerciser) | 48 / 76 / 101 (62) | 88 / 186 / 246 (109) |
| knowledge index (5 s check granularity) | 6,163 / 13,006 (22) | 6,625 / 13,425 (80) |
| archive → content archived | 13,603 / 14,272 (34) | 13,267 / 13,414 (55) |
| restore | 4,470 / 4,870 (34) | 4,471 / 4,792 (55) |
| recording delete | 6,661 / 6,887 (16) | 6,662 / 6,881 (38) |
| title | 13,052 / 21,210 (337) | 12,569 / 21,240 (879) |

The product's stage histogram for the Postgres engine over the same window
(p50 / p95 / p99): wake → loop 10 / 24 / 43 ms (n ≈ 5,000), settle → loop
15 / 42 / 220 ms (n ≈ 2,240), **timer lateness 3 / 414 / 852 ms** (n ≈ 148;
finding 7).

Postgres server load over the window (1-minute samples): 338 transactions/s
(597 max), 1,391 statements/s, 1,045 KiB/s WAL, 152 connections (173 max), at
most 1 lock wait at once, 0 NOTIFY queue waits. CPU per workload (cores, avg /
max): turn workers 0.63 / 1.05, API 0.15 / 0.22, control workers 0.11 / 0.21,
Temporal history 0.26 / 0.33.

## 4afdcca rollout checks

- **Peek fence.** Before the upgrade, `orchestrator_sessions` rows of the
  Temporal workspaces took 129 updates and 72 inserts in 10 minutes. After
  it, 0 updates and 0 inserts, with the row count flat at 4,031. The fence
  now touches only listed workspaces and no longer writes `updated_at`.
- **Connections** (`pg_stat_activity`): 161–166 in total before and 166
  after. By role: `opengeni_app` 57 → 67, `opengeni_temporal` 65 → 60, plus
  `opengeni-orchestrator-listen` 5.
- **Process registry.** `orchestrator_processes` lists 7 rows (api ×2,
  control ×2, turn ×3), all `release=4afdcca drain=auto engine=running`.
  Moves in waited for their acknowledgement (moves table, note ²).
- **New gauges** (scraped every minute since 21:55):
  - `opengeni_orchestrator_postgres_overdue_work`: jobs 0, schedules 0;
  - `engine_not_running` 0; `listen_connected{worker-control}` 1;
  - `postgres_owned_work`: sessions 7, schedules 67, dispatches 5 (Postgres
    cohort, steady);
  - hints 0.6/s and hint statements 0.44/s.

  `unattended_due_sessions` has no series. None of the new alerts
  (OverdueWork, CoordinatorMissing, EngineNotRunning, ListenDisconnected)
  would have fired.
- **Multi-day timers** started before the upgrade are still waiting on both
  engines (`wait.days`, the first due 2026-12-09 14:30).

## 603c37a rollout and checks

Head **`603c37a919594781c42799085d719094a1948f78`**, tag `603c37a`
(4afdcca plus 13 commits: claim lookahead with one local timer for parked
waits, finding 7; paged settle scan, finding 9; column-limited runtime
UPDATE grant in 1898; `moves_seen text[]` in 1899; `status` process
summary; Engine coverage panel). No new migration files.

- **Hand-applied schema differences** (maintenance connection, 01:26:32,
  before the rollout; see finding 10 for what this caused):
  `REVOKE UPDATE ON orchestrator_workspace_engines FROM opengeni_app;
  GRANT UPDATE (state, effective_at, settled_at, updated_at) ON
  orchestrator_workspace_engines TO opengeni_app;` and `ALTER TABLE
  orchestrator_processes ADD COLUMN moves_seen text[] NOT NULL DEFAULT
  '{}'`. Both now match the edited 1898/1899.
- **Rollout**: `IMAGE_TAG=603c37a SOURCE_REF=603c37a9… deploy/deploy.sh`,
  01:33:26–01:36:39, then a second rolling restart for the runtime Secret.
- **Connections** (`pg_stat_activity`): before, at 01:28 on 4afdcca,
  `opengeni_app` 72, `opengeni_temporal` 53, admin 21, azuresu 8, other 5
  (159). During the rollout 196–227, after it 159. Over 01:38–08:20 the
  average was 160 (max 184).
- **`status`** now ends with `processes (seen in the last 90 s): api 2
  (engine running 2), control 2 (engine running 2), turn 3 (engine running
  3); release 603c37a`. While a move in waits, it lists each laggard with
  its role, release, drain mode, engine state and "list read N s before the
  move" (cycle 8: all 7 listed for about 12 s, then effective).
- **Engine coverage panel metrics**: `opengeni_orchestrator_engine_not_running`
  0 on every worker pod across 01:38–08:20 (401 samples);
  `opengeni_orchestrator_unattended_due_sessions` 0 and
  `coordinator_seen_seconds` 0–17 s (API only, read through the exerciser,
  finding 8); `postgres_overdue_work` jobs 0 and schedules 0 throughout.
- **Multi-day timers** still waiting on both engines across the upgrade.

### Parked-timer lateness re-measured (finding 7 fix)

| measure (ms, p50 / p95 / p99) | Postgres | Temporal |
|---|---|---|
| product `stage_seconds{stage="timer_lateness"}`, 81bbc2b (16:23–21:36) | 3 / 414 / 852 (≈148) | – |
| same on 603c37a, 01:38–08:20 (p50 and p95 of 5-minute windows, max) | 3 / 5 | – |
| same on 603c37a, 24 minutes after the burst (n ≈ 16) | 2.5 / 4.8 / 5.0 | – |
| human-input expiry lateness (exerciser), 81bbc2b | 416 / 722 / 833 (20) | 90 / 116 / 161 (63) |
| **human-input expiry lateness, 603c37a (01:38–08:20)** | **50 / 60 / 68 (17)** | 91 / 242 / 327 (116) |
| answer or expiry → resumed turn, 603c37a | 193 / 294 / 466 (55) | 283 / 987 / 2,035 (369) |
| 90 s timer burst at 01:53:48, `session.wait.finished` − `deadlineAt` | 4,484 / 7,992 / 8,730 (12) | 3,858 / 8,766 / 8,870 (12) |
| same burst, wake → turn start | 405 / 712 (12) | 506 / 695 (12) |

The fix works: parked waits now fire within a few ms of their deadline on
Postgres, and human-input expiry on Postgres is faster than on Temporal.
The exerciser's `wait.*` timer lateness (`session.wait.finished` against the
wait's `deadlineAt`) stays at ≈ 3–5 s p50 on **both** engines, as on every
earlier head (81bbc2b: 2,910 / 8,008 against 3,143 / 8,550 ms). That spread
is shared and comes from outside the orchestrator stage (the wait tool's
deadline is stamped when the tool call starts, before the turn ends), so it
is not an engine difference.

### Per-engine comparison on 603c37a (01:38–08:20 UTC, 402 minutes)

Load offered: 35.7 running turns on average (48 max), 0.52 turn starts/s,
12,515 turns. In every type, 0 occurrences failed, were lost or ran double
(`SOAK_RUN=soak-b GROUP=engine soak/report.sh 2026-12-09T01:38:00Z
2026-12-09T08:20:00Z`).

| metric (ms, p50 / p95 / p99) | postgres (n) | temporal (n) |
|---|---|---|
| message → turn start (dispatch) | 263 / 603 / 1,964 (916) | 346 / 766 / 1,768 (6,355) |
| API accept (send message) | 256 / 490 / 1,197 | 251 / 468 / 1,241 |
| time to first streamed event | 2,140 / 7,192 / 7,899 | 2,188 / 7,086 / 7,974 |
| turn start → first model request | 394 / 4,829 / 5,187 | 405 / 4,779 / 5,111 |
| human-input expiry lateness | 50 / 60 / 68 (17) | 91 / 242 / 327 (116) |
| answer/expiry → resumed turn | 193 / 294 / 466 (55) | 283 / 987 / 2,035 (369) |
| wake → turn start (`wait.*`) | 408 / 786 / 2,939 (67) | 493 / 1,040 / 3,360 (390) |
| cancel → stopped | 288 / 459 / 509 (28) | 650 / 948 / 1,904 (156) |
| child dispatch | 312 / 548 / 864 (38) | 386 / 794 / 1,757 (194) |
| child result → parent wake | 417 / 864 / 2,010 | 668 / 1,175 / 2,305 |
| goal continuation delay | 1,222 / 1,481 / 1,583 (17) | 1,226 / 2,009 / 2,925 (113) |
| schedule fire delay (all kinds, incl. per-account pacing) | 3,936 / 8,689 / 9,554 (370) | 4,289 / 9,215 / 10,184 (2,544) |
| one-shot schedule nominal → turn start | 737 / 2,308 / 8,201 (20) | 902 / 2,048 / 7,795 (160) |
| document index (exerciser) | 50 / 79 / 85 (18) | 96 / 184 / 339 (106) |
| knowledge index (5 s check granularity) | 6,649 / 12,429 (15) | 6,550 / 13,169 (127) |
| archive → content archived | 13,937 / 14,576 (17) | 13,278 / 13,522 (88) |
| restore | 4,515 / 4,972 (17) | 4,511 / 4,949 (88) |
| recording delete | 6,678 / 6,726 (5) | 6,685 / 6,950 (66) |
| title | 13,280 / 20,808 (231) | 12,636 / 20,992 (1,385) |

Product stage histogram, Postgres engine (p50 / p95 of 5-minute windows):
wake → loop 10–18 / 26–78 ms, settle → loop 15–20 / 24 ms (800 ms once),
dispatch → start 14–18 / 25–153 ms, timer lateness 3 / 5 ms, cancel → stop
175–375 / 243–488 ms. `loop_to_dispatch` p95 reads 1–3 s in a few 5-minute
windows: these are the 7-minute overlap-schedule turns on existing chats,
whose next queued turn waits for the running one by design; the
exerciser's dispatch p95 (603 ms against 766 ms on Temporal) shows no
regression. 55 s at 01:38–01:39 is the rollout restart.

Postgres server over the window (1-minute samples): 368 transactions/s (890
max), 1,509 statements/s, 1,219 KiB/s WAL, 160 connections (184 max), at
most 6 lock waits at once, `LWLock:LockManager` seen in 17 of 400 samples
(max 12 at once), 0 deadlocks; Azure Monitor CPU 23 % average (77 % max),
memory 63 %, IOPS 213 average (1,189 max). CPU per workload (cores, avg /
max): turn workers 0.61 / 0.99, API 0.17 / 0.25, control workers 0.11 /
0.23, Temporal history 0.30 / 0.45. Memory max: turn workers 4.4 GiB, control
2.4 GiB, API 2.1 GiB.

## 1b32dc6 rollout and checks (final head)

Head **`1b32dc6cc6d1885917b93d1859bdd1e4f3e441dd`**, tag `1b32dc6`
(603c37a plus 9 commits: coalesced parked-timer wake claims across
processes, marker clear flips only unleased rows, turn-lane job handover to
the base queue, delayed-job handover fixes, stale workspace list re-read
before fencing, `status` copy, `activation.fences` checks the cutover marker
first). No migration or grant change, so there was no hand-made schema step.

- **Rollout** 14:39:06–14:41:39, pods only. 0 failed occurrences, 0 double
  (1,334 completed in 14:20–15:05). The process registry showed `release
  1b32dc6` for every live process; old turn pods drained their turns.
- **Connections**: 173 before (`opengeni_app` 85), 196 during the rollout,
  179 after the old pods were gone (`opengeni_app` 76, `opengeni_temporal` 68).
- **Parked-timer lateness** (product histogram, Postgres engine, 9 minutes
  after the burst, n ≈ 14): **2.5 / 4.8 / 5.0 ms**, unchanged from 603c37a.
  On the burst of 24 × 90 s timers at 14:42, measured by the exerciser
  (`session.wait.finished` − `deadlineAt`): Postgres 1,440 / 4,736 / 6,398 ms,
  Temporal 4,997 / 7,339 / 7,403 ms. As before, this includes a shared delay
  outside the orchestrator stage.
- **Per engine, 14:42–15:05** (small window, p50 / p95 / p99):
  - dispatch: Postgres 278 / 750 / 1,396 ms (86), Temporal 404 / 1,438 / 2,374 ms (267);
  - wake → turn: Postgres 490 / 964 ms (14), Temporal 767 / 1,147 ms (20);
  - time to first streamed event: 2,261 / 7,169 ms against 2,489 / 7,522 ms;
  - child dispatch: 422 ms against 487 ms;
  - schedule fire delay: 3,076 / 7,414 ms against 3,949 / 7,521 ms.

  Postgres server load: 537 transactions/s, 1,753 statements/s, 1,328 KiB/s
  WAL, 172 connections (194 max), 0 lock waits.
- **Moves**: one out-and-back on `lt-tenant-001` (moves table). The move in
  became effective 9.3 s after the command, once all 7 live processes
  (`release=1b32dc6`) had acknowledged it. It settled 341 s after
  effective. The move out took 676.8 s to settle (finding 12).

## Stuck-work checker

Scraped every minute (`opengeni_orchestrator_stuck_work{kind}`,
`_persistent`, `_oldest_seconds`, `opengeni_orchestrator_stuck_work_total{kind,action}`,
check age). From 13:17 on 12-08 to 08:29 on 12-09, across all four heads
(1,153 samples): **no stuck work found and no repair** on any kind
(job_overdue, job_active_expired, turn_lease_expired, wake_outbox_stalled,
turn_outcome_unwoken, turn_queued_unpicked, schedule_fire_overdue,
session_due_unclaimed, session_lease_expired, turn_cancel_unacknowledged);
all 160 `stuck_work_total` series stayed at 0 and `_persistent` never rose.
Both checks (`schedules+jobs`, `sessions:opengeni-runs-ts`) ran every
≈ 40–57 s. The exerciser's own app-database stuck scan (234 samples) also
found nothing. With no repair, there is nothing to root-cause.

## Findings

1. **API-started background jobs on Postgres workspaces waited for the
   control workers' idle job poll** (24e6813; reported to the lead 14:31;
   **fixed in 81bbc2b**). Document
   indexing (knowledge drop → `indexed_at`) takes 712 / 1,076 ms p50 / p95 on
   the Postgres workspaces against 100 / 221 ms on Temporal. Root cause:
   `packages/orchestrator/src/jobs/runtime.ts` wakes only the starting
   process's lanes after a local start; the API starts the job and runs no
   lanes, so a control worker picks it up at its idle poll (`idlePollMs`
   2,000, backing off from 1,000). Suggested fix: NOTIFY on job insert,
   turned into a lane wake by the control workers' existing LISTEN
   connection.
   Re-measured on 81bbc2b (16:22–16:53, a spaced burst of knowledge drops
   on two Postgres and two Temporal workspaces plus the exerciser's own):
   drop → indexed **26 / 76 / 86 ms on Postgres (n=28) against 54 / 188 /
   381 ms on Temporal (n=29)**, p50 / p95 / p99. The regression is gone and
   Postgres is now faster.
   Re-measured on 4afdcca (23:24–23:28, 12 rounds of spaced drops on
   `lt-tenant-001` (Postgres) and `lt-tenant-003` / `lt-tenant-005`
   (Temporal), plus the exerciser's own):

   | measure (ms, p50 / p95 / p99) | Postgres | Temporal |
   |---|---|---|
   | exerciser: API response → `indexed_at` | 4 / 50 / 59 (12) | 51 / 76 / 170 (26) |
   | app DB: document row created → `indexed_at` | 99 / 207 / 230 (12) | 134 / 187 / 307 (26) |
   | same app-DB measure on 81bbc2b (16:22–16:53) | 80 / 120 / 130 (22) | 137 / 193 / 569 (23) |

   The fix holds on 4afdcca: Postgres equals or beats Temporal. Over the
   whole 81bbc2b window the exerciser measured 48 / 76 / 101 ms (n=62)
   against 88 / 186 / 246 ms (n=109).
2. **Human-input expiry lateness is ≈ 0.2 s higher on Postgres** (330 / 570
   ms against 106 / 275 ms), small samples; still well within the product's
   expectations. Watched as the soak goes on; root-caused in finding 7.
3. **`scheduled_task_runs.scheduled_at` is null on main too.** The run is
   created by the shared activity `apps/worker/src/activities/scheduled-tasks.ts`
   with `scheduledAt: null` hard-coded (main d28199fb line 1767, the PR at
   24e6813 line 1677), so it is null on both engines (checked: 0 of 72 runs
   in ten minutes had it, 18 of them on the Postgres workspaces). Not a PR
   regression.
4. **Account deletion is not covered.** In mixed mode it stays on Temporal
   by design (workspace-less). The only start path is
   `POST /v1/me/account-deletion`, which needs a managed sign-in human
   identity (a managed-auth session or an `ogapp_` native-app token); this
   deployment runs in configured (access-key) mode without managed auth. The
   operator script `scripts/retry-account-deletion.ts` only re-queues a
   terminally blocked request and `POST /_og/internal/account-deletion/:id`
   runs a step for an existing request with its ticket. There is no
   operator or admin path that starts a deletion for a throwaway user.
5. **No DST transition falls inside the soak window.** Checked every IANA
   zone (tzdata 2026f) from 2026-12-08 for 130 days: the first offset
   change anywhere is America/Miquelon on 2027-03-14 05:00 UTC (Lord Howe
   and the southern-hemisphere zones change in April and October). The
   soak's `calendar_tz` schedules (Europe/Oslo) keep exercising time-zone
   calendar fires; DST itself is covered only by the PR's oracle tests.
6. **Harness false positive: cancel occurrences flagged double (not a
   product bug).** The cancel scenario counted a turn with more than one
   execution attempt as a double. Three cases had three sequential attempts:
   paused, then `worker_shutdown` from a rolling deploy, then completed.
   Two were soak-a at 13:12 and 13:14, during the 24e6813 rollout and after
   the Phase A results window; one was soak-b at 21:38, during the 4afdcca
   rollout. Each attempt ended before the next started and exactly one
   completed. The rule now counts more than one completed attempt (commit
   a48e2ebd), and the three occurrences were reclassified as completed in
   the soak database.
7. **Parked timers on Postgres fire up to ≈ 1.2 s late** (performance, not
   correctness; reported to the lead 23:32). On 81bbc2b, human-input expiry
   lateness was 416 / 722 / 833 ms on the Postgres workspaces (n=20)
   against 90 / 116 / 161 ms on Temporal (n=63). The product's own
   `opengeni_orchestrator_stage_seconds{backend="postgres",
   stage="timer_lateness"}` reads 3 / 414 / 852 ms over the same window
   (n≈148).

   Root cause: `packages/orchestrator/src/sessions/coordinator.ts` `wait()`
   parks any wait longer than `parkAfterMs` (60 s) by releasing the
   session with `next_wake_at` = deadline. No process arms a local timer
   for that deadline, so only the jittered claim poll picks the session up
   (`claimPollMs` 1,000 ms × 0.8–1.2, on each of the 2 control workers;
   claim SQL `next_wake_at <= now()` in `sql/sessions.ts`). Shorter waits
   stay in memory and fire on time, hence the 3 ms p50. Every wait over a
   minute is affected: human-input expiry, `wait.minutes`, `wait.hours`
   and `wait.days` timers.

   In the `wait.*` tables the gap disappears inside a ≈ 3 s lateness that
   both engines share (2,839 against 2,964 ms p50). The effect is bounded by
   the poll interval.

   Possible fix: when a claim or sweep reads the earliest parked
   `next_wake_at` within the next poll interval, arm a `setTimeout` that
   calls `kickClaim` at that time.
8. **The API's metrics listener needs the access key**, so the harness
   Prometheus gets 401 from `opengeni-api-metrics:9464`. API-side gauges
   (`coordinator_seen_seconds`, `unattended_due_sessions`, the API's
   overdue-work and engine-not-running gauges) were therefore missing from
   the stored series. `soak/health.sh` now reads them through the exerciser
   with the access key. On 4afdcca: `unattended_due_sessions` 0 and
   `coordinator_seen_seconds` 0–17 s, refreshed every 30 s.

   The chart's ServiceMonitor sets no credentials either. In access-key
   mode, an operator's Prometheus would get the same 401, and
   `OpenGeniOrchestratorCoordinatorMissing` could never fire. This is
   worth a line in the chart docs; it is not a PR #8574 change.
9. **On 4afdcca a move into Postgres takes 21–23 minutes to settle**
   (scaling, no lost work; reported to the lead 00:07). `lt-tenant-001`
   was effective at 22:35:07 and settled at 22:55:56. `lt-tenant-000` was
   effective at 23:29:51 and settled at 23:52:26. On 24e6813 the moves in
   settled in 4.7–7.9 minutes.

   Root cause: 4afdcca replaced the visibility listing of running Temporal
   loops with a per-workspace database scan (`sessions/cutover.ts`
   `handOverWorkspaceLoops`). The scan advances one page of 50 sessions
   (`limit`) per sweep beat, and a beat comes every 30 s
   (`startOrchestratorMigrationSweep` `everyMs` default; the worker runtime
   passes none). Each session in the page costs a Temporal `describe()`.

   The candidate query (`sql/workspaces.ts`
   `listOrchestratorWorkspaceLoopCandidates`) includes every session that
   has a `backend = 'temporal'` row in `orchestrator_sessions`, at any age.
   The earlier heads' peek fence created such rows for every session. That
   gives 1,000 candidates in `lt-tenant-001` and 1,103 in `lt-tenant-000`,
   so one pass takes 20–23 beats, about 10–11.5 minutes.

   The first pass after `effective_at` still finds busy loops and asks them
   to hand over (sweep log at 22:44:57). The move then settles at the end
   of the second pass (22:55:56), which matches both moves to the minute.
   Settle time grows linearly with the workspace's session count (N / 50 ×
   30 s per pass).

   Possible fixes: page several batches per beat within a time budget, or
   skip idle sessions whose Temporal run was already seen closed.

   **Fixed in 603c37a** (paged settle scan within a 10 s budget per beat,
   8 `describe()` calls at once, closed runs skipped until their activity
   changes). Moves in on 603c37a settled 421 s and 253 s after taking
   effect, bounded by the longest turn still running on Temporal (moves
   table, note ⁴), not by the scan.
10. **Upgrade outage from hand-applying an in-place migration edit before
   the rollout** (test-environment artefact, operator-caused; reported to
   the lead 01:45, acknowledged). At 01:26:32, before rolling 603c37a, the
   1898 grant change (table-wide `UPDATE` replaced by the column-limited
   grant) was applied by hand while the 4afdcca pods were still serving.
   The 4afdcca runtime posture check (`packages/db/src/runtime-posture.ts`)
   requires the table-wide grant, so every 4afdcca pod (7) failed readiness
   with 503 from ≈ 01:26:34 until the 603c37a pods replaced them (≈ 01:34–
   01:35). For about 7 minutes the API had no endpoints: 74 exerciser
   occurrences failed with "no session" or "create 0" because their
   requests never reached the API. They are marked in the soak database
   with `detail.cause`; the 603c37a per-engine window starts after the
   rollout (01:38). No session
   was lost or doubled; work already accepted resumed after the rollout.
   No real environment ran the old 1898, so this cannot happen outside
   this test. The lesson for later rounds: roll the pods first and apply
   hand-made schema or grant differences only after every old pod is gone.
11. **Fake-model pod restarts** (harness, not product). One of the four
   fake-model pods exited with code 132 (illegal instruction) at 00:05:49
   and 07:04:18; Kubernetes restarted it at once and the other three kept
   serving. No occurrence failed around either restart (0 failed in the
   01:38–08:20 window, which contains the second one).
12. **A move out of Postgres settles in proportion to the workspace's
   Postgres-owned sessions** (scaling, no lost work; 1b32dc6; reported to
   the lead 15:01). `lt-tenant-001` moved out at 14:42:06 (effective
   14:42:10) with 1,147 Postgres-owned sessions. It settled at 14:53:20
   (676.8 s). The earlier moves out had 234–654 sessions and took 261–330 s.
   `status` read 1,147 → 594 → 244 left, about 50 per 30 s.

   Root cause: the Temporal-primary (rollback) half of
   `runOrchestratorMigrationSweep` (`sessions/cutover.ts`) reads one
   `listPostgresOwnedOrchestratorSessions` page per beat (`limit` 50,
   `everyMs` 30 s). It has none of the per-beat time budget that the move-in
   scan received in 603c37a9. 1,147 / 50 × 30 s ≈ 690 s, which matches.

   Routing switched after 4.2 s, and nothing was lost or doubled. Only the
   moving → settled bookkeeping, and with it the next move, waits.

   Possible fix: give the rollback paging the same `WORKSPACE_SCAN_BUDGET_MS`
   loop.

## Cost log

Same resources as Phase A (`RESULTS-soak-temporal-baseline.md`, prices are
North Europe list prices, node rows include the OS disk). Nothing was added
for Phase B.

| resource | SKU | created (UTC, 2026-12-08) | state | $/hour |
|---|---|---|---|---|
| AKS system pool | 3 × Standard_D4s_v4 | 09:38 | running | 0.723 |
| AKS sandbox pool | 1 × Standard_D4s_v4 (autoscale 1–3, at 1) | 09:40 | running | 0.241 |
| Load balancer + egress IP | Standard | 09:29:44 | running | 0.030 |
| Postgres `pgorch-soak-pg` | GP_Standard_D4ds_v5 | 09:29:44 | running | 0.395 |
| Postgres storage | 128 GiB P10 | 09:29:44 | running | 0.022 |
| ACR `pgorchsoakacr` | Standard | 09:29:52 | running | 0.028 |
| Storage accounts, Key Vault | | 09:28–09:30 | running | cents |
| **Total** | | | | **1.44/hour ≈ $34.50/day** |

Spent to 14:30 UTC: ≈ $7.25 (5.0 hours). Since the environment was created
(≈ 09:30 UTC on 12-08), to 23:36 UTC: 14.1 hours, ≈ $20.30; to 08:30 UTC on
12-09: 23.0 hours, ≈ $33.10; to the stop on 12-09 (AKS stopped 15:12:40,
Postgres stopped 15:14:56, both verified by ARM: `powerState Stopped`, state
`Stopped`): **29.7 hours, ≈ $42.80** (running rate $1.44/hour ≈
$34.50/day). Real-model spend: $0. Image builds ran on the shared dev VM,
which is not counted here.

**While stopped** (AKS and Postgres stopped, nothing deleted), the group
still costs about **$0.08/hour ≈ $2.00/day**:

| resource | while stopped | $/day |
|---|---|---|
| AKS node OS disks (4 × 128 GiB managed) | kept | ≈ 0.75 |
| Postgres storage (128 GiB P10) and backups | kept | ≈ 0.55 |
| ACR Standard (images 17d7fec … 1b32dc6) | kept | 0.67 |
| egress public IP, storage accounts (incl. `pgorchsoaktfstate`), Key Vault | kept | ≈ 0.15 |
| AKS control plane (Free tier), nodes, Postgres compute | stopped | 0 |

Azure starts a stopped flexible server again automatically after 7 days;
stop it again if it is not in use by then.

## Stopped environment and restart

Stopped on 2026-12-09 for the DBOS-variant head-to-head (worker session
aa32e01d, branch `pgorch/dbos-variant`), which restarts and reuses this
environment. Kept: the resource group, the node and Postgres disks, all
databases (`opengeni`, `temporal`, `temporal_visibility`, the `soak`
ledger with every occurrence), the ACR images, the Terraform state
(`pgorchsoaktfstate`) and the Helm releases.

State: deployed head `1b32dc6` in mixed mode (Temporal default;
`lt-tenant-000` edf28a66 and `lt-tenant-001` dfe17eea settled on Postgres).
The exerciser was at `SOAK_RATE=0.2`.

The harness state directory (`HARNESS_STATE_DIR`: kubeconfig, `env`,
`tenants.json`, generated values) is on the W4 agent machine under
`/workspace/.w4/soak/state`. It holds credentials, so it was not copied to
the shared dev VM. Everything in it can be rebuilt in a new state directory:

- `env` comes from the same vault references as in Phase A (`ARM_*` service
  principal, `PG_ADMIN_PASSWORD`, `PG_APP_PASSWORD`, `PG_TEMPORAL_PASSWORD`,
  `OPENGENI_ACCESS_KEY`, `OPENGENI_OPENSANDBOX_API_KEY`);
- `kubeconfig` comes from `refresh_kubeconfig` (lib/kube.sh);
- `tenants.json` (8 tenants with their tokens) is kept in the cluster as
  secret `opengeni-loadtest/loadtest-tenants`;
- the exerciser's connection strings are kept in secret
  `opengeni-loadtest/soak-credentials`, and the runtime settings in
  `opengeni/opengeni-runtime`;
- `deploy/deploy.sh` regenerates `gen-<tag>/`.

The dev VM keeps `/w/w4/src` (the 1b32dc6 tree used for the builds). The
W4 BuildKit container, its volume and the `w4-builder` buildx builder were
removed; `images/build-and-push.sh` creates them again on first use.

Restart, using ARM REST and no az CLI, from any checkout of this branch:

```sh
source <state>/sh.sh                       # or: set -a; . profiles/soak.env; set +a; . lib/common.sh; . lib/kube.sh; . lib/sql.sh
arm POST "$PG_PATH/start?api-version=2022-12-01" '{}'      # Postgres first
arm POST "$AKS_PATH/start?api-version=2024-09-01" '{}'     # then AKS
arm GET "$PG_PATH?api-version=2022-12-01" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["state"])'   # Ready
arm GET "$AKS_PATH?api-version=2024-09-01" | python3 -c 'import sys,json;print(json.load(sys.stdin)["properties"]["powerState"])'  # Running
refresh_kubeconfig && kubectl get pods -A   # everything comes back by itself; the API waits for Postgres
soak/engine.sh status                       # both Postgres workspaces settled, release 1b32dc6
soak/health.sh                              # gauges 0, stuck work 0
# resume the soak at full rate (or another image: IMAGE_TAG=<tag> SOURCE_REF=<sha> deploy/deploy.sh first)
SOAK_RUN=soak-b SOAK_RATE=1 ENGINE_SQL=default SOAK_PG_WORKSPACES=lt-tenant-000,lt-tenant-001 \
  STUCK_PROMQL='sum(max by (kind) (opengeni_orchestrator_stuck_work))' soak/deploy.sh
# stop again: AKS first, then Postgres
arm POST "$AKS_PATH/stop?api-version=2024-09-01" '{}'
arm POST "$PG_PATH/stop?api-version=2022-12-01" '{}'
```

Waits and schedules that came due while the cluster was stopped fire when
it comes back, on the engine that owns their workspace. The exerciser checks
them against their deadline, so expect large lateness for those occurrences.
Use a new `SOAK_RUN` label for a new comparison so its tables start clean.

## How to rerun or continue

```sh
source <state>/sh.sh                       # KUBECONFIG, HARNESS_STATE_DIR, profiles/soak.env
soak/engine.sh status                      # per-workspace engine rows and work left on each engine
SOAK_RUN=soak-b soak/move.sh lt-tenant-000 temporal     # one recorded move
SOAK_RUN=soak-b CYCLES=2 HOLD=600 soak/move-cycle.sh lt-tenant-001   # out-and-back cycles
SOAK_RUN=soak-b soak/rollout.sh            # recorded rolling redeploy, same images
SOAK_RUN=soak-b GROUP=engine soak/report.sh 2026-12-08T13:17:00Z     # per-engine tables
SOAK_RUN=soak-b GROUP=move soak/report.sh  # occurrences by engine at start > end
```

A newer head: `TARGETS="api worker web sandbox" images/build-and-push.sh <sha> <tag>`,
then (test environment only) `APPLY=1 soak/rename-migrations.sh <new src worktree>`
for renumbered migrations, then `IMAGE_TAG=<tag> SOURCE_REF=<sha> deploy/deploy.sh`
and `soak/deploy.sh` with the Phase B environment above.
