# Temporal backend baseline (Azure test environment, 2026-12-07)

Baseline for comparing Opengeni's Temporal backend with the Postgres
orchestrator (`OPENGENI_ORCHESTRATOR=postgres`) on the same environment.
Images: commit `a62bbfb` of `pgorch/postgres-orchestrator` (default behaviour =
Temporal, identical to main). All load ran on the fake model server; no real
model was called.

## Summary

- The system was healthy at 1x. It saturated between 2x and 3x, at a ceiling
  of about 3.3–3.5 completed turns/s with this test's ~28 s turns. 10x
  collapsed at the API.
- What broke first was the application database (`opengeni` on the shared
  flexible server), not Temporal and not the cluster:
  1. The first limit was commit serialization on Postgres's database-wide
     NOTIFY lock. Every update to `sessions` and every insert into
     `session_turns` fires `pg_notify` through the session-list triggers. On
     average 40 commits queued on that lock at 3x, and 223 at 10x.
  2. With those triggers disabled as a diagnostic, throughput rose 23% (3.31 →
     4.07 turns/s). Dispatch p50 fell from 6.5 s to 2.2 s. The next limit was
     lock-manager contention: each turn transaction takes 200–370 relation
     locks, against Postgres 17's 16 fast-path slots per backend.
  3. Within one organization, a per-organization exclusive advisory lock
     serializes every message send. send_message took 18.6 s p50 at 3x with
     all sessions in one organization.
- Temporal itself stayed small at every level:
  - history ≤ 1.9 cores, frontend ≤ 0.9, matching ≤ 0.2
  - 53–68 DB connections
  - orchestration hops (stages 2–5a) took 238 ms p50 at 1x
- Correctness held at every level and in both required chaos tests: 0
  messages without a turn, 0 double executions, 0 turns completed twice.
- Required chaos results:
  - turn-worker kill: turns on the killed pod resumed after 122.7 s, which
    equals the `runAgentTurn` heartbeat timeout of 2 minutes
  - Postgres restart: interrupted turns resumed after 26.3 s p50; the server
    was back after 55 s; 16 sends were rejected with 503

## Environment (resource group `rg-opengeni-pgorch-test`, North Europe)

Everything is tagged `owner=temporal-rewrite`, `requester=bendik` and built
with the repo's own Terraform (`deploy/terraform/azure`, through `azure/tf.sh`
and its plan guard) and Helm chart (`deploy/deploy.sh`).

| Piece | What |
|---|---|
| AKS `pgorch-test-aks` | 7 × Standard_D4s_v4 (started at 3, scaled to 7 for 3x), outbound SNAT 3600 ports/node, no ingress (port-forward only) |
| Postgres `pgorch-test-pg` | Flexible Server 17, MO_Standard_E8ds_v5 (production's compute shape), 512 GiB P20 (production's size; levels marked *P10* ran on 128 GiB P10), shared_buffers 16 GiB, max_connections 1000, `pg_stat_statements` (track_planning on), `log_autovacuum_min_duration` set, public endpoint with firewall rules for the AKS egress IP and the dev VM |
| Temporal | Official Temporal chart, 2 replicas per service (production's shape), persistence `temporal` and `temporal_visibility` databases **on the same flexible server** as Opengeni (production also runs Temporal on Postgres) |
| Opengeni | Repo chart, `azure-managed` profile, configured access mode; api ×2, worker-control ×2, worker-turns scaled per level (≤ 27 turns per pod) |
| Fake model | `fake-model/server.ts` ×2, OpenAI-compatible (Responses and Chat Completions, streaming, tool calls), set as the deployment's OpenAI-compatible provider |
| Load generator | `loadgen` pod (Bun), 150 sessions per process, `BUN_CONFIG_MAX_HTTP_REQUESTS=4096` |
| Metrics | Azure Monitor (REST), SQL snapshots via the `loadtest-tools` pod, in-cluster Prometheus (cAdvisor and Opengeni metrics), wait-event sampling every ~20 s |
| ACR `pgorchtestacr` | Images `opengeni/*:a62bbfb`, plus `loadtest/*` |

## Load definition and peaks

Peaks were read read-only from the Grafana Production and Grafana Staging
connectors (Prometheus datasource `prometheus`). Production covers about 31
days and staging about 7 days.

| Metric | Production | Staging | Query |
|---|---|---|---|
| Peak running turns (= concurrently active sessions; a session runs one turn at a time) | 47 | **81** | `max_over_time(sum(opengeni_turns_inflight{namespace="opengeni"})[30d:1m])` |
| Peak of the 5-minute average | 30.2 | 50.5 | `max_over_time(sum(avg_over_time(opengeni_turns_inflight[5m]))[30d:5m])` |
| Turn activities in flight, peak | 64 | 85 | `max_over_time(sum(opengeni_turn_worker_activities_inflight)[30d:1m])` |
| Peak wake rate | 1.11/s | 3.03/s | `max_over_time(sum(rate(opengeni_session_workflow_wake_observations_total{outcome="signal_accepted"}[5m]))[30d:5m])` |
| Peak turn start rate | 0.895/s | 0.40/s | `max_over_time(sum(rate(opengeni_turns_total[5m]))[30d:5m])` |

**1x = 90 concurrent sessions**, about 81 running turns: the higher of the
two peaks, from staging.

Each session is a closed loop:

- create the session (first message), hold its SSE stream
- per turn: send a message → fake model turn (1 s to first token, then about
  27 s of streaming in 27 chunks) → exponential think time with a 3 s mean
- turn mix: 5% `wait_for_input` timers (30 s), 2% `request_human_input`
  expiries, 3% pause (cancel) and resume
- 10 once-schedules per run

1x sustains about 2.3 turns/s and wakes/s. That is about 2.5× production's
peak turn rate and 0.75× staging's peak wake rate. Turns here are shorter
than real turns, so turn and wake rates per running turn are higher than in
production.

Levels with `-mt` spread sessions over 40 organizations, created by
`deploy/tenants.sh`, as production traffic is spread. Single-organization
levels put every session in one organization and so measure the
per-organization send lock.

## Results per level

Cells are p50 / p95 / p99 in ms unless the row says otherwise.

Each level ran for 600 s with a 60 s ramp (10x: 480 s); the report covers the
whole run including the drain. Raw data and per-level `report.md` files are in
`$HARNESS_STATE_DIR/results/<level>/`.

Level notes:

| Level | Storage | Notes |
|---|---|---|
| T-1x | P10 | single organization |
| T-3x | P10 | single organization |
| T-3x-mt-nonotify | P20 | **diagnostic only**: hot NOTIFY triggers disabled |
| other levels | P20 | 40 organizations |

<!-- LEVELS -->

Notes on the rows:

- "Wake latency" is stage 2: the message is accepted and the session
  workflow records the wake signal.
- Timer lateness is measured from the `wait_for_input` deadline to the wait
  finishing, and to the next turn starting.
- Cancel is the pause control: from the API call to the attempt quiescing.
- Scheduled-task delay is runAt → run fired, and → turn.started.
- Time to first streamed event runs from the client sending the message to
  the first content delta arriving on its SSE stream. It includes the fake
  model's fixed 1000 ms time to first byte.
- Dead-worker recovery is measured by the chaos tests below, under a
  60-session probe load. It is a fixed heartbeat timeout and does not depend
  on load.
- At 10x almost every `create_session` and `send_message` hit the client's
  60 s timeout, so client-side latency rows there cover only the few turns
  the client saw. The DB rows are authoritative: 1,736 turns completed, 0
  lost, 0 double, 772 turns retried, up to 5 attempts.

### What breaks first, and in which order

1. **1x:** healthy. Dispatch was 445 ms p50 and 1.1 s p99. Postgres CPU
   averaged 26%.
2. **2x:** see the 2x column; this is the knee.
3. **3x:** Postgres CPU peaks at 98–99%.
   - Commits queue on the NOTIFY lock: mean 40, max 82 sessions waiting.
   - Single organization: the per-organization advisory lock dominates
     (send_message 18.6 s p50).
   - 40 organizations: sends take 4.6 s p50, dispatch 6.5 s p50.
   - Throughput stops growing at 3.3–3.5 turns/s.
4. **10x:** the NOTIFY queue averages 223 sessions (max 298).
   - API requests do not complete within 60 s. The API has no load shedding,
     so requests wait instead of failing fast with 429/503.
   - Turn activities miss heartbeats and are retried, up to 5 attempts.
   - Throughput stays at about 3.2 turns/s; nothing is lost or duplicated.
5. **Cluster:** never the bottleneck. Nodes peaked well below capacity and
   AKS was scaled from 3 to 7 nodes only for the turn-worker pod count. The
   earlier node-level limits were fixed in the environment (see below).

### Diagnostic: the NOTIFY lock's share (T-3x-mt vs T-3x-mt-nonotify)

`deploy/notify-triggers.sh disable` switched off `sessions_list_update`,
`sessions_list_projection_update`, `sessions_list_connection_wait_update_v1`,
`session_turns_list_insert_delete` and `session_turns_list_attention_update`
for one run. They were re-enabled afterwards; their status was checked.

| Metric | T-3x-mt | triggers off |
|---|---|---|
| Turns/s | 3.31 | 4.07 |
| Dispatch p50 / p95 | 6.5 / 12.0 s | 2.2 / 7.8 s |
| Stage 2 (wake recorded) p50 | 2.1 s | 0.56 s |
| turn.started → model request p50 | 12.3 s | 4.1 s |
| Commits queued on NOTIFY (mean) | 40 | 0 |
| Sessions waiting on LWLock LockManager (mean / max) | 22 / 74 | 27 / 127 |

The second limit is the lock manager:

- A single `sessions`, `session_turns`, `session_events` or
  `session_turn_attempts` write transaction holds 200–370 relation locks.
- `sessions` has 27 indexes, 56 triggers, 16 outgoing and 110 incoming
  foreign keys and 18 RLS policies.
- `session_turns` has 16 indexes, 42 triggers and 60 incoming foreign keys.
- Postgres 17 has 16 fast-path lock slots per backend. Every lock beyond
  that goes through the shared lock-manager partitions.

## Message → turn start in stages (Temporal)

Stages 2–5 come from Temporal workflow history: 40 sampled follow-up
messages per level, via `metrics/temporal-stages.py`. Stage 1 and stages 7–8
come from the load generator's client timestamps and the session events. All
values are cumulative from "message accepted" (the `user.message` event
time), except stage 1, which is the API call.

<!-- STAGES -->

Orchestration share (stages 1–5) at 1x, p50:

- The API accepts the message in 276 ms.
- Accepted → turn.started takes 457 ms:
  - 238 ms in Temporal hops: signal 74, loop task 25, peek 71, schedule
    activity 37, worker pickup 17
  - 206 ms for the turn worker's claim and startup DB work (5a → 5b)
- Stages 6–7 (turn.started → first model request) take 504 ms. There is no
  sandbox in this test, so this is context building and DB work.
- The fake model's time to first byte is 1000 ms.
- The SSE delivery of the first delta (stage 8) takes about 195 ms beyond
  that.

So orchestration is about 0.73 s of the 2.48 s TTFE at p50.

### Today's values from staging and production (read-only Grafana, 12 h window, 2026-12-07)

| Stage signal | Production p50 / p95 / p99 | Staging p50 / p95 / p99 |
|---|---|---|
| Stages 1–5 together (`opengeni_turn_startup_milestone_duration_seconds{milestone="queue"}`: durable queueing → turn started) | 0.755 / 0.986 / 1.574 s | 4.5 / 29.2 / 101 s |
| Stage 6 sandbox (`opengeni_turn_startup_phase_duration_seconds{phase="sandbox_establish"}`) | 0.007 / 3.88 / 4.79 s | 0.012 / 0.152 / 1.463 s |
| Stage 7 first model request (`milestone="provider_dispatch"`) | 1.63 / 8.08 / 9.71 s | 9.27 / 58.3 / 245 s |
| Model first byte (`milestone="first_byte"`) | 3.61 / 8.46 / 9.82 s | 9.90 / 58.8 / 250 s |
| Stream boundary → next delta (`opengeni_stream_ttft_seconds`, not the same as stage 8) | 1.29 / 9.42 / 26.2 s | – |

Production Prometheus has no Temporal SDK or server latency metrics, so
stages 2–5 cannot be split there.

### Stages without a signal, and the smallest instrumentation (not implemented)

| Stage | Gap | Smallest addition |
|---|---|---|
| 2–5 in production | No per-hop timing (only the combined `queue` milestone) | Turn on the Temporal SDK's runtime metrics (Prometheus or OTel exporter in `Runtime.install`): `temporal_workflow_task_schedule_to_start_latency` and `temporal_activity_schedule_to_start_latency` by task queue. This is configuration, not code paths. |
| 2–4 in Postgres mode | Needs timestamps the new engine owns | Keep `created_at` / `claimed_at` on the wake outbox and job rows, and record which coordinator claimed the session. `metrics/temporal-stages.py` then gets a SQL twin. |
| 5 | `session_turn_attempts.worker_id` is empty in Temporal mode | Write the worker identity (pod name) on the attempt. That also gives per-node cancel and recovery analysis. |
| 6 | Not exercised here (`sandboxBackend: none`) | None needed: the production histogram exists. Rerun with a sandbox backend if stage 6 matters for the comparison. |
| 8 | No server-side signal of the first event reaching a client | One histogram in the SSE route: when it writes the first content delta of a turn, observe now − `user.message` occurredAt. The load generator measures this at the client today. |

## Chaos (Temporal)

Probe: 60 sessions over 40 organizations, 60 s turns, `chaos/run.sh`.
"Recovery" runs from the action to the interrupted turn running again on
another attempt.

| Scenario | Turns in flight | Interrupted → resumed | Recovery p50 / p95 / max | DB lost / double / completed twice | Client-visible |
|---|---|---|---|---|---|
| kill-turn-worker (force delete a worker-turns pod mid-turn) | 51 | 6 → 6 | 122.7 / 123.0 / 123.0 s | 0 / 0 / 0 | Interrupted turns stalled for the heartbeat timeout (`runAgentTurn` heartbeatTimeout = 2 minutes, `apps/worker/src/workflows/activities.ts`). Other turns were unaffected: dispatch p50 502 ms in the 2 minutes after, against 602 ms before. |
| pg-restart (Azure flexible server restart mid-turn) | 52 | 8 → 8 | 26.3 / 27.1 / 27.1 s | 0 / 0 / 0 | Server back after 55 s. 16 `send_message` 503s, 463 SSE stream errors (clients reconnect), one message waited 108 s for its turn. Dispatch p95 3.3 s in the 2 minutes after. |

The other scenarios are implemented but were not run for the baseline:
`kill-control-worker`, `network-drop`, `rolling-deploy`, `wake-storm`,
`timers` and `cancel-cross-node` (see `chaos/run.sh`).

## Postgres detail

Per-level CPU, memory, IOPS, connections and tps are in the level table.
Further detail per level is in `report.md`:

- top statements with calls/s and mean time
- hot tables with live and dead tuples and autovacuum counts
- connections by database and application
- wait events

Notable figures:

- **Connections under load:**
  - 1x: opengeni 45, temporal 68, visibility 19
  - 3x (40 organizations): opengeni 209, temporal 59, visibility 16
  - 10x: opengeni 418, temporal 53, visibility 13
- **Temporal's own query load at 1x:**
  - `executions` updates 196/s
  - `current_executions` updates 199/s
  - `activity_info_maps` inserts 152/s
  - all under 0.05 ms mean
- **Temporal's queries at 3x (40 organizations):**
  - `shards … FOR SHARE` 454/s at 4.7 ms mean
  - `history_node` inserts 92/s
  - these slow down because they share the saturated server
- **Hottest Opengeni statements at 3x (40 organizations):**
  - `session_events` insert: 119/s, 33.6 ms mean
  - session row select: 35/s, 85 ms mean
  - RLS scope CTE: 583/s, 3.4 ms mean
  - `pg_advisory_xact_lock_shared`: 188/s, 10 ms mean
  - `knowledge_entry_read`: 13.6/s, 131 ms mean
- **Churn and bloat:**
  - `session_tenancy_fenced_access_capabilities`: about 2 inserts and 2
    deletes per turn event; 238k each at 3x
  - `session_event_cursors`: 102k updates at 3x
  - `sessions`: 58k updates at 3x
  - Temporal `executions` and `current_executions`: 330k updates at 3x
  - Autovacuum kept up: 11–13 autovacuums per hot table per run, dead
    tuples under 300 on every hot table after each run
  - No temp files and no deadlocks

## Product issues found

1. **NOTIFY commit serialization.** The `notify_session_list_change`
   triggers on `sessions` (status, active turn, `updated_at`, …) and
   `session_turns` make almost every turn transition call `pg_notify`.
   - Postgres serializes the commits of all notifying transactions in the
     database on one lock, held through the commit's WAL flush.
   - This is the first ceiling under any orchestrator backend.
   - Fix options:
     - send the hint after commit from the application, or from a separate
       short transaction
     - debounce or batch per workspace
     - drop `updated_at` from the trigger's column list
   - The Postgres orchestrator must not NOTIFY inside hot-path transactions.
2. **Lock-manager contention.** Turn transactions take 200–370 relation
   locks, because of the hot tables' breadth: indexes, triggers, foreign keys
   and RLS policies.
   - Postgres 18 sizes fast-path slots from `max_locks_per_transaction`, so
     upgrading with a larger setting is a candidate mitigation. It is
     untested.
   - Fewer indexes and triggers on the hot tables would also help.
3. **Per-organization exclusive advisory lock on every message send.**
   - Where: `withSessionActivityRlsScope` organization-membership fence,
     enabled by `captureTurnAuthority` on every send
     (`packages/core/src/domain/sessions.ts` around line 2524;
     `packages/db/src/database.ts` around line 1885).
   - Effect: a busy organization's sends run one at a time (18.6 s p50 at 3x
     in one organization).
   - Fix: take it shared, or only when a membership-bound capture is
     actually needed.
4. **Late `wait_for_input` timers.** They fire 2.1 s late at p50 and 5.0 s
   at p95 even at 1x. Human-input expiry timers are 0.1 s late.
5. **Dead turn worker recovery takes 2 minutes** (heartbeat timeout). This
   is a design parameter and a clear target for the Postgres engine, for
   example lease expiry with shorter heartbeats.
6. **No load shedding in the API.** At 10x, requests hang past 60 s instead
   of failing fast. Heartbeat misses then cause up to 5 attempts per turn.
7. **Database restart behaviour.** A Postgres restart returns 503 on sends
   and drops SSE streams. Clients recover, but one message waited 108 s for
   its turn.
8. **`session_turn_attempts.worker_id` is empty.**
9. **No create-organization API in configured mode.** Multi-organization
   load needs direct SQL seeding (`deploy/tenants.sh`).

## Environment problems met (all fixed in the environment, none in product code)

- **Postgres memory:** GP_Standard_D4ds_v5 (16 GiB) ran out of memory and
  crash-restarted twice at 3x. Resized to E8ds_v5, production's shape.
- **Disk IOPS:** P10 storage (500 IOPS) reached 88–100% disk IOPS consumed.
  Resized to 512 GiB P20, production's size.
- **SNAT ports:** AKS default SNAT (1024 ports per node) was exhausted
  towards the public Postgres endpoint, which timed out DB connections. Set
  `aks_outbound_ports_allocated = 3600`.
- **Bun fetch cap:** Bun caps concurrent fetches at 256 per process, which
  stalled SSE streams. Fixed with `BUN_CONFIG_MAX_HTTP_REQUESTS=4096` and
  150 sessions per process.
- **Idempotency key collisions:** reusing a level name reused client
  idempotency keys (409). Fixed with unique run ids.
- **Terraform drift:** plans show `microsoft_defender` drift from
  subscription policy on AKS. Postgres-only changes use `TF_TARGET`.
- **ACR SKU:** the repo's ACR module hardcodes the Standard SKU; the brief
  suggested Basic.

## Rerun

See `README.md`, section "Rerun against a new image". Compare levels with:

```bash
metrics/compare.py $HARNESS_STATE_DIR/results/T-1x-mt $HARNESS_STATE_DIR/results/P-1x-mt
```

## Cost log

<!-- COSTLOG -->
