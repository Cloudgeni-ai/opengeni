# Soak Phase B: mixed mode, per-workspace engine moves (PR #8574)

Run label `soak-b`, from 2026-12-08 13:16:44 UTC. Same environment as Phase A
(`RESULTS-soak-temporal-baseline.md`): `rg-opengeni-pgorch-soak`, AKS 3 ×
D4s_v4 + sandbox pool, flexible server GP D4ds_v5, fake model only.

Status: **in progress** (interim numbers to 14:30 UTC; the multi-day timers
are still running). This file is updated as the soak goes on.

## Deployment

| | |
|---|---|
| Head | from 13:11: `24e68134a5184fc6f936e809324e7af039ba2e3d`, tag `24e6813`; from 16:19: **`81bbc2b85ace2f59cf122ccaffbeeabdac7bb48f`**, tag `81bbc2b` (pgorch/postgres-orchestrator; job-start wake fix, schedule DST/catch-up alignment with main #8640, slimming, main d28199fb) — images `api`, `worker`, `web`, `sandbox` |
| Rolled out | 13:11–13:14 UTC with `IMAGE_TAG=24e6813 SOURCE_REF=24e68134a5… deploy/deploy.sh` (rolling, over the Phase A 17d7fec pods, exerciser running); 16:19–16:21 UTC with `IMAGE_TAG=81bbc2b SOURCE_REF=81bbc2b85a… deploy/deploy.sh`, same way |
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

## Stuck-work checker

Scraped every minute (`opengeni_orchestrator_stuck_work{kind}`,
`_persistent`, `_oldest_seconds`, `opengeni_orchestrator_stuck_work_total{kind,action}`,
check age). To 14:30: **no stuck work found and no repair** on any kind
(job_overdue, job_active_expired, turn_lease_expired, wake_outbox_stalled,
turn_outcome_unwoken, turn_queued_unpicked, schedule_fire_overdue,
session_due_unclaimed, session_lease_expired, turn_cancel_unacknowledged);
both checks (`schedules+jobs`, `sessions:opengeni-runs-ts`) ran every
≈ 40 s. The exerciser's own app-database stuck scan also found nothing.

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
2. **Human-input expiry lateness is ≈ 0.2 s higher on Postgres** (330 / 570
   ms against 106 / 275 ms), small samples; still well within the product's
   expectations. Watched as the soak goes on.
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

Spent to 14:30 UTC: ≈ $7.25 (5.0 hours). Real-model spend: $0.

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
