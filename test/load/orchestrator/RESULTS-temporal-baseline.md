# Temporal backend baseline (Azure test environment, 2026-12-07)

Baseline for comparing Opengeni's Temporal backend with the Postgres
orchestrator (`OPENGENI_ORCHESTRATOR=postgres`) on the same environment.
Images: commit `a62bbfb` of `pgorch/postgres-orchestrator` (default behaviour =
Temporal, identical to main). All load ran on the fake model server; no real
model was called.

## Summary

- The system was healthy at 1x. 2x was the knee and the throughput peak
  (4.0 completed turns/s with this test's ~28 s turns, dispatch p50 1.3 s).
  At 3x throughput fell back to 3.3 turns/s while latency rose sharply
  (dispatch p50 6.5 s). 10x collapsed at the API.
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

| Metric | T-1x-mt | T-2x-mt | T-3x-mt | T-10x-mt | T-3x | T-3x-mt-nonotify |
|---|---|---|---|---|---|---|
| Orchestrator | temporal | temporal | temporal | temporal | temporal | temporal |
| Sessions (concurrent) | 90 | 180 | 270 | 900 | 270 | 270 |
| Turn workers | 4 | 7 | 11 | 30 | 11 | 11 |
| Turns observed (outcomes) | 1551 {"completed": 1551} | 2786 {"completed": 2786} | 2445 {"completed": 2426, "timeout": 19} | 1576 {"completed": 1, "rejected": 1320, "timeout": 255} | 2603 {"completed": 2602, "timeout": 1} | 2957 {"completed": 2956, "timeout": 1} |
| Throughput, turns/s | 2.14 | 4.01 | 3.31 | 0 | 3.49 | 4.07 |
| DB: turns completed per second of run | 2.26 | 4.22 | 3.52 | 3.15 | 3.68 | 4.28 |
| API errors (5xx/429/timeouts) | 0 | 0 | 0 | 1986 | 0 | 0 |
| API send_message | 234 / 480 / 758 | 1052 / 3048 / 4809 | 4608 / 10143 / 13179 | 60001 / 60002 / 60003 | 18616 / 26201 / 28276 | 5704 / 13695 / 16709 |
| API create_session | 388 / 617 / 853 | 609 / 4797 / 7361 | 1892 / 9105 / 9933 | 60001 / 60002 / 60002 | 2616 / 15974 / 16442 | 1896 / 11056 / 12858 |
| API pause (control) | 112 / 305 / 465 | 491 / 1726 / 2030 | 2359 / 5323 / 6269 | 10 / 10 / 10 | 2097 / 7146 / 9376 | 1980 / 4307 / 5429 |
| Message accepted → turn.started (dispatch, stages 2–5) | 479 / 1040 / 1323 | 1293 / 3454 / 4661 | 6481 / 11977 / 14718 | 13162 / 20690 / 21811 | 561 / 2076 / 5863 | 2162 / 7826 / 10428 |
| Client send → turn.started received | 742 / 1405 / 1869 | 2592 / 6153 / 8262 | 12084 / 17529 / 20129 | 44641 / 186906 / 197140 | 24963 / 33827 / 37398 | 11447 / 19046 / 23301 |
| Stage 1: client send → message accepted (API) | 242 / 493 / 758 | 1027 / 3072 / 5164 | 4522 / 9886 / 12994 | 60001 / 60002 / 60003 | 18292 / 25832 / 28215 | 5489 / 13439 / 16597 |
| Stage 2 (wake latency): accepted → wake recorded in session loop | 76 / 160 / 234 | 311 / 1231 / 1449 | 2088 / 3503 / 3876 | – | 120 / 279 / 1127 | 561 / 1407 / 1706 |
| Stage 3a: accepted → loop task running | 106 / 220 / 336 | 483 / 1553 / 2213 | 2392 / 3723 / 4298 | – | 151 / 505 / 1174 | 690 / 1908 / 2653 |
| Stage 3b: accepted → loop found the work | 184 / 391 / 568 | 701 / 2668 / 2916 | 2932 / 5954 / 7897 | – | 238 / 628 / 1365 | 1039 / 2858 / 3858 |
| Stage 4: accepted → turn dispatched to turn worker | 234 / 469 / 684 | 764 / 2821 / 3274 | 3145 / 6014 / 8652 | – | 276 / 667 / 1420 | 1177 / 3486 / 4093 |
| Stage 5a: accepted → turn worker picked it up | 252 / 499 / 756 | 800 / 2987 / 3311 | 3335 / 6084 / 8901 | – | 298 / 685 / 1458 | 1261 / 3722 / 4881 |
| Stage 5b: accepted → turn.started (claimed) | 576 / 916 / 1177 | 1521 / 4288 / 5170 | 7299 / 11126 / 15049 | – | 522 / 1096 / 2136 | 2143 / 7230 / 8276 |
| Stage 7: accepted → first model request (history sample) | 1145 / 2240 / 2811 | 2729 / 6930 / 9981 | 19567 / 32485 / 38735 | – | 4135 / 7050 / 11494 | 5497 / 19116 / 25875 |
| Stage 7→8: first model request → first delta at client (incl. 1000 ms fake TTFB) | 1207 / 1594 / 1870 | 1632 / 2976 / 4853 | 7460 / 12707 / 14009 | 36460 / 116974 / 136961 | 11176 / 18255 / 22860 | 6732 / 15617 / 17214 |
| turn.started → first model request (stages 6–7) | 555 / 1369 / 1928 | 1338 / 3533 / 4895 | 12283 / 26427 / 31584 | 17962 / 32371 / 37578 | 3257 / 8884 / 11949 | 4113 / 13522 / 20971 |
| Time to first streamed event (client send → first delta) | 2581 / 3866 / 4568 | 5376 / 11030 / 13253 | 30752 / 46961 / 50940 | 58973 / 152741 / 167288 | 34030 / 46046 / 51976 | 20960 / 38190 / 45671 |
| Timer lateness: wait_for_input fired | 1722 / 4771 / 5800 | 2219 / 5297 / 6244 | 3942 / 7101 / 9244 | – | 1785 / 4431 / 4883 | 2996 / 7178 / 8934 |
| Timer lateness: next turn started | 2425 / 5301 / 6604 | 4113 / 7772 / 9626 | 12201 / 19856 / 21159 | – | 2582 / 8295 / 10959 | 7932 / 14494 / 19317 |
| Human-input expiry lateness | 126 / 190 / 282 | 338 / 792 / 1249 | 717 / 1539 / 1644 | 564 / 564 / 564 | 154 / 554 / 744 | 483 / 1762 / 2363 |
| Cancel (pause) → attempt stopped | 711 / 1134 / 1214 | 1292 / 3039 / 4074 | 5076 / 10886 / 14673 | – | 2625 / 7464 / 9912 | 2471 / 7125 / 7868 |
| Scheduled task runAt → fired | 425 / 824 / 824 | 942 / 1906 / 1906 | 2983 / 4436 / 4436 | – | 464 / 2019 / 2019 | 2112 / 7142 / 7142 |
| Scheduled task runAt → turn.started | 1295 / 2289 / 2289 | 2570 / 6045 / 6045 | 13661 / 22241 / 22241 | – | 1284 / 3873 / 3873 | 3954 / 18525 / 18525 |
| DB: messages without a turn / double turns | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| DB: turns completed twice / retried attempts | 0 / 74 | 0 / 136 | 0 / 104 | 0 / 772 | 0 / 112 | 0 / 133 |
| Postgres CPU % (avg / max) | 28.08 / 43.16 | 66.67 / 96.53 | 58.20 / 98.78 | 52.67 / 98.74 | 24.95 / 97.65 | 64.01 / 98.34 |
| Postgres memory % (avg / max) | 38.87 / 41.67 | 43.88 / 48.09 | 44.78 / 53.09 | 49.92 / 70.32 | 39.71 / 53.86 | 47.49 / 53.29 |
| Postgres IOPS (avg / max) | 351.25 / 491 | 386.83 / 587 | 277.00 / 488 | 241.08 / 493 | 213.12 / 617 | 394.77 / 594 |
| Postgres disk IOPS consumed % (avg / max) | 11.75 / 17 | 11.20 / 20 | 11.81 / 20 | 11.04 / 20 | 46.32 / 100 | 14.08 / 23 |
| Postgres connections (avg / max) | 177.21 / 201 | 213.75 / 239 | 233.68 / 296 | 369.48 / 495 | 202.14 / 308 | 277.00 / 292 |
| Postgres tps (max) | 939.07 | 1704.73 | 1568.90 | 1562.07 | 1320.53 | 1665.47 |
| Commits queued on NOTIFY lock (mean / max per sample) | 0 / 0 | 0 / 5 | 40 / 82 | 223 / 298 | – | 0 / 0 |
| Sessions waiting on Lock:object (mean / max per sample) | – | 0 / 5 | 40 / 82 | 223 / 299 | – | – |
| API CPU cores (avg / max) | 0.89 / 1.19 | 1.54 / 1.91 | 1.02 / 1.85 | 0.31 / 1.19 | 0.66 / 1.95 | 1.50 / 1.96 |
| API memory GiB (avg / max) | 0.93 / 1.04 | 1.05 / 1.25 | 0.98 / 1.17 | 0.88 / 1.15 | 0.94 / 1.23 | 1.07 / 1.23 |
| Turn workers CPU cores (avg / max) | 2.31 / 3.19 | 4.38 / 5.54 | 3.05 / 5.88 | 2.62 / 7.39 | 1.94 / 5.32 | 4.94 / 6.72 |
| Turn workers memory GiB (avg / max) | 3.53 / 5.31 | 4.64 / 5.21 | 5.93 / 7.50 | 11.24 / 15.79 | 4.93 / 6.94 | 8.89 / 13.28 |
| Control worker CPU cores (avg / max) | 0.24 / 0.33 | 0.43 / 0.57 | 0.30 / 0.61 | 0.24 / 0.98 | 0.17 / 0.47 | 0.43 / 0.66 |
| Temporal history CPU cores (avg / max) | 0.69 / 0.91 | 1.14 / 1.38 | 0.93 / 1.65 | 0.94 / 1.91 | 0.49 / 1.34 | 1.21 / 1.55 |
| Temporal frontend CPU cores (avg / max) | 0.27 / 0.35 | 0.43 / 0.54 | 0.38 / 0.66 | 0.42 / 0.84 | 0.21 / 0.55 | 0.47 / 0.60 |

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

1. **1x:** healthy. Dispatch was 479 ms p50 and 1.3 s p99. Postgres CPU
   averaged 28%.
2. **2x:** the knee and the throughput peak: 4.0 turns/s, dispatch 1.3 s
   p50 / 4.7 s p99, Postgres CPU 67% average with peaks at 97%, first
   commits queuing on the NOTIFY lock (max 5).
3. **3x:** Postgres CPU peaks at 98–99%.
   - Commits queue on the NOTIFY lock: mean 40, max 82 sessions waiting.
   - Single organization: the per-organization advisory lock dominates
     (send_message 18.6 s p50).
   - 40 organizations: sends take 4.6 s p50, dispatch 6.5 s p50.
   - Throughput falls back from 4.0 to 3.3–3.5 turns/s.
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

Stage rows per level, p50 / p95 / p99 in ms (same data as the level table):

| Stage (cumulative from message accepted unless noted) | T-1x-mt | T-2x-mt | T-3x-mt | T-10x-mt |
|---|---|---|---|---|
| Stage 1: client send → message accepted (API) | 242 / 493 / 758 | 1027 / 3072 / 5164 | 4522 / 9886 / 12994 | 60001 / 60002 / 60003 |
| Stage 2 (wake latency): accepted → wake recorded in session loop | 76 / 160 / 234 | 311 / 1231 / 1449 | 2088 / 3503 / 3876 | – |
| Stage 3a: accepted → loop task running | 106 / 220 / 336 | 483 / 1553 / 2213 | 2392 / 3723 / 4298 | – |
| Stage 3b: accepted → loop found the work | 184 / 391 / 568 | 701 / 2668 / 2916 | 2932 / 5954 / 7897 | – |
| Stage 4: accepted → turn dispatched to turn worker | 234 / 469 / 684 | 764 / 2821 / 3274 | 3145 / 6014 / 8652 | – |
| Stage 5a: accepted → turn worker picked it up | 252 / 499 / 756 | 800 / 2987 / 3311 | 3335 / 6084 / 8901 | – |
| Stage 5b: accepted → turn.started (claimed) | 576 / 916 / 1177 | 1521 / 4288 / 5170 | 7299 / 11126 / 15049 | – |
| turn.started → first model request (stages 6–7) | 555 / 1369 / 1928 | 1338 / 3533 / 4895 | 12283 / 26427 / 31584 | 17962 / 32371 / 37578 |
| Stage 7: accepted → first model request (history sample) | 1145 / 2240 / 2811 | 2729 / 6930 / 9981 | 19567 / 32485 / 38735 | – |
| Stage 7→8: first model request → first delta at client (incl. 1000 ms fake TTFB) | 1207 / 1594 / 1870 | 1632 / 2976 / 4853 | 7460 / 12707 / 14009 | 36460 / 116974 / 136961 |
| Time to first streamed event (client send → first delta) | 2581 / 3866 / 4568 | 5376 / 11030 / 13253 | 30752 / 46961 / 50940 | 58973 / 152741 / 167288 |

Orchestration share (stages 1–5) at 1x (40 organizations), p50:

- The API accepts the message in 242 ms (stage 1).
- Accepted → turn.started takes 479 ms (session events; 576 ms in the
  40-message history sample):
  - 252 ms in Temporal hops up to worker pickup: signal 76, loop task 30,
    peek 78, schedule activity 50, worker pickup 18
  - about 320 ms for the turn worker's claim and startup DB work (5a → 5b)
- Stages 6–7 (turn.started → first model request) take 555 ms. There is no
  sandbox in this test, so this is context building and DB work.
- The fake model's time to first byte is 1000 ms; the first delta reaches
  the client about 200 ms after that (stage 7 → 8 is 1207 ms in total).

So orchestration (stages 1–5) is about 0.72 s of the 2.58 s TTFE at p50.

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

The environment stays up for phase 2 (Postgres backend) on the same resources. Stop times and hours × list price are recorded in `RESULTS-postgres-comparison.md` when AKS and Postgres are stopped.

| resource | type | sku | created (UTC) | stopped/scaled (UTC) | deleted (UTC) | notes |
|---|---|---|---|---|---|---|
| pgorchtesttfstate | storage account | Standard_LRS StorageV2 | 2026-12-07T10:45:05Z | n/a | kept | Terraform state for the test env |
| pgorch-test-aks | AKS managed cluster (Free tier control plane) | 3 x Standard_D4s_v4 nodes (128 GB managed OS disk each) in AKS-managed RG MC_rg-opengeni-pgorch-test_pgorch-test-aks_northeurope | 2026-12-07T10:47:27Z (ready ~10:51Z) | | | node RG auto-created by AKS, tagged owner/requester, deleted with the cluster |
| pgorch-test-pg | PostgreSQL Flexible Server 17 | GP_Standard_D4ds_v5, 128 GiB P10, no HA | 2026-12-07T10:47:25Z (ready ~10:52Z) | | | |
| pgorchtestacr | Container Registry | Standard (module hardcodes Standard) | 2026-12-07T10:47:26Z | n/a | kept | |
| pgorchtestfiles | Storage account (Opengeni files) | Standard_LRS | 2026-12-07T10:47:25Z | n/a | | |
| pgorchtestkv | Key Vault | standard | 2026-12-07T10:47:25Z | n/a | | no secrets stored |
| pgorch-test-aks-egress-ip | Public IP (AKS egress) | Standard static | 2026-12-07T10:47:25Z | | | |
| kubernetes (MC_ RG) | Standard Load Balancer (AKS-managed) | Standard | 2026-12-07T~10:50Z | | | |

Node pool scaling (Standard_D4s_v4, each with a 128 GB managed OS disk):

| change | requested (UTC) | done (UTC) |
|---|---|---|
| 3 → 7 nodes | 2026-12-07T11:51:01Z | 2026-12-07T11:52:58Z |

Postgres compute changes:

| change | requested (UTC) | done (UTC) | reason |
|---|---|---|---|
| GP_Standard_D4ds_v5 → MO_Standard_E8ds_v5 (shared_buffers 4 → 16 GiB) | 2026-12-07T12:18:43Z | 2026-12-07T12:27:29Z | D4ds_v5 ran out of memory and crash-restarted twice at 3x (memory 100%); E8ds_v5 matches production's Postgres compute |
| storage 128 GiB (P10, 500 IOPS) → 512 GiB (P20, 2300 IOPS); cannot be shrunk | 2026-12-07T14:03:04Z | 2026-12-07T14:09:55Z | disk IOPS consumed reached 88–100% at P10 during 1x/3x; 512 GiB matches production's storage size |

AKS outbound SNAT ports: Terraform `aks_outbound_ports_allocated` 0 (automatic, 1024 ports/node at 7 nodes) → 3600 per node, applied 2026-12-07T12:35:16Z–12:36:58Z (no cost change). Reason: two API/control nodes exhausted their 1024 SNAT ports to the public Postgres endpoint (Failed SNAT connections from 12:07Z), timing out new DB connections.
