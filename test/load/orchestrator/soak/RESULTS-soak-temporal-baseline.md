# Soak Phase A: Temporal-only baseline (PR #8574 head 17d7fec, default mode)

Window: 2026-12-08 10:45–13:07 UTC (142 minutes of steady 1x load after
the exerciser's harness fixes; run label `soak-a`). The exerciser keeps
running after this window; later numbers come from `soak/report.sh`.

## Summary

- **Every exercised type completed with 0 failed, 0 lost, 0 stuck and 0
  double** occurrences (3,945 turn and feature occurrences, 894 persistent-schedule
  fires and 40 schedule pause/resume operations;
  the "running" ones in the table below are still within their deadline,
  mostly hour- and day-long timers).
- **Offered load:** 36 running turns on average (max 48), 0.52 turn starts/s
  (peak minute 1.02/s), 4,446 turns, over 8 test organizations with one
  workspace each. That is the earlier measured staging peak (81 running
  turns, 5-minute average 50; 0.4 turn starts/s) and production peak
  (0.9 turn starts/s) order of magnitude, held continuously.
- **Stage latencies** (p50 / p95 / p99): API accept 258 / 492 / 1,218 ms;
  message → turn start 362 / 764 / 1,659 ms; turn start → first model request
  377 / 4,750 / 5,191 ms (the tail is sandbox turns: sandbox resume inside
  model preparation, 4.4 s p95); time to first streamed event at the client
  2,145 / 6,993 / 7,835 ms (includes the fake model's 0.2–2 s first byte).
- **Waits and wakes:** timer lateness 3.1 / 8.4 / 8.7 s; wake → turn start
  501 / 834 / 2,133 ms; human-input expiry lateness 94 / 124 / 268 ms;
  answer → resumed turn 305 / 649 / 1,456 ms; child result → parent wake
  700 / 1,006 / 1,358 ms; goal continuation 1.25 / 1.55 / 2.1 s; cancel →
  stopped 638 / 784 / 827 ms.
- **Schedules:** one-shot fire delay 308 / 470 / 2,289 ms; calendar 377 ms
  p50. Interval, overlap and pause/resume schedules all start on the same
  minute in each organization (5 per organization), so they show the
  product's per-account start pacing: 4.1 / 9.2 / 9.8 s. No missed or
  doubled fire; overlap `skip` fires were recorded as skipped runs.
- **Background workflows:** archive (content archived after 13.3 s p50,
  restore 4.4 s), knowledge indexing 6.4 / 12.7 / 13.2 s (5-second polling
  granularity), document indexing 93 / 182 / 259 ms, recording deletion
  6.6 s.
- **Resources:** turn workers 0.55 cores (3 pods, 1.9 GiB), API 0.15 cores
  (2 pods, 0.76 GiB), control workers 0.09 cores (2 pods, 0.8 GiB), Temporal
  0.46 cores total (history 0.29). Flexible server: CPU 24% average (max
  65%), 156 IOPS (30% of the P10 budget), 168 connections, 1,588
  statements/s, 956 KiB/s WAL, lock waits at most 1, no NOTIFY-queue waits.
- **Stuck work:** the app-database scan found nothing at any sample.

## Environment

| | |
|---|---|
| Resource group | `rg-opengeni-pgorch-soak`, North Europe, every resource tagged owner=temporal-rewrite, requester=bendik (AKS's managed node group `MC_rg-opengeni-pgorch-soak_pgorch-soak-aks_northeurope` is created by AKS itself) |
| Built from | the repo's `deploy/terraform/azure` (tfvars `azure/soak-env.tfvars.json`, existing RG, remote state in `pgorchsoaktfstate`) and Helm chart at 17d7fec |
| AKS `pgorch-soak-aks` | Kubernetes 1.36, Free tier; system pool 3 × Standard_D4s_v4 (D4ds_v5 is not allowed for AKS in this subscription); sandbox pool 1 × D4s_v4, autoscale 1–3, tainted for OpenSandbox |
| Postgres `pgorch-soak-pg` | Flexible Server GP_Standard_D4ds_v5, PostgreSQL 17, 128 GiB P10, `max_connections` 1000; databases `opengeni`, `temporal`, `temporal_visibility`, `soak` (exerciser ledger); `pg_stat_statements`, `log_autovacuum_min_duration=0`, `track_io_timing`, Azure Monitor database-activity metrics on |
| Temporal | official chart 1.2.0 in `opengeni-platform`, persistence on the flexible server (as production) |
| Opengeni | images `api`, `worker`, `web`, `sandbox` at tag `17d7fec` in ACR `pgorchsoakacr` (Standard); API ×2, control workers ×2, turn workers ×3, web ×1; `OPENGENI_ORCHESTRATOR` unset (Temporal) |
| Sandboxes | OpenSandbox on the sandbox pool, real `exec_command` in every `turn.sandbox` occurrence |
| Model | fake OpenAI-compatible server ×4 (`fake-model/server.ts`), also the embedding provider; real-model spend $0 |
| Tenants | 8 organizations `lt-tenant-000…007`, one workspace and workspace API key each (`deploy/tenants.sh 8`); billing is disabled in configured mode, so no credit balances |
| Exposure | no ingress and no public endpoint; `kubectl port-forward` or the `loadtest-tools` pod; Postgres firewall allows the AKS egress IP and the dev VM only |

## Cost log

Prices: North Europe pay-as-you-go list prices (Azure Retail Prices API), as
in `RESULTS-postgres-comparison.md`. Node rows include the P10 OS disk.

| resource | SKU | created (UTC, 2026-12-08) | stopped / deleted | $/hour | running to 13:07 ($) |
|---|---|---|---|---|---|
| AKS `pgorch-soak-aks` system pool | 3 × Standard_D4s_v4 | 09:38 | running | 0.723 | 2.53 |
| AKS sandbox pool | 1 × Standard_D4s_v4 (autoscale 1–3, stayed at 1) | 09:40 | running | 0.241 | 0.84 |
| Load balancer + egress IP `pgorch-soak-aks-egress-ip` | Standard | 09:29:44 | running | 0.030 | 0.11 |
| Postgres `pgorch-soak-pg` | GP_Standard_D4ds_v5 | 09:29:44 (ready 09:35:49) | running | 0.395 | 1.43 |
| Postgres storage | 128 GiB P10 | 09:29:44 | running | 0.022 | 0.08 |
| ACR `pgorchsoakacr` | Standard | 09:29:52 | running | 0.028 | 0.10 |
| Storage `pgorchsoaktfstate`, `pgorchsoakfiles`; Key Vault `pgorchsoakkv` | Standard_LRS; standard | 09:28:10; 09:29:44; 09:29:44 | running | cents | – |
| **Total so far** | | | | **1.44/hour** | **≈ 5.10** |

**Daily cost while running:** about $34.50 (nodes $23.14, Postgres $9.48 plus
storage $0.53, ACR $0.67, load balancer and IP $0.72). Each extra sandbox
node adds $5.78/day. The dev VM `pgorch-soak-dev` (D16ds_v4) is the lead's
and not counted here.

## Product and environment findings

1. **Scheduled-task runs have no `scheduled_at` on Temporal** (null for every
   run); only `fired_at`. The soak matches fires to nominal times by
   `fired_at`. Worth keeping in mind when comparing per-engine fire data.
2. **Per-account start pacing dominates fire delay** when several schedules
   of one organization share a minute (4–10 s), while lone fires take
   0.3 s. Not a defect; it separates orchestrator delay from pacing.
3. **Timer lateness on Temporal is 3–9 s** (p50 3.1 s), wake → turn start
   0.5 s. Use as the comparison point for the Postgres timers in Phase B.
4. **Meeting summaries need a subscription model** (`no_subscription` with a
   metered model), so `recordingImportedSummaryWorkflow` runs but does not
   start a summary chat here.
5. **Account deletion is unreachable in configured (access-key) mode**: it
   needs a managed sign-in human identity.
6. Deploy-path issues met while building the environment (harness works
   around them, no product change): AKS does not allow Standard_D4ds_v5 in
   this subscription; the sandbox image needs `--build-arg
   OPENGENI_SOURCE_SHA` for the artifact runtime check; the stack
   generator's runtime Secret overrides `OPENGENI_SANDBOX_BACKEND`; a changed
   runtime Secret does not roll the pods.

## Full report (`SOAK_RUN=soak-a soak/report.sh 2026-12-08T10:45:00Z 2026-12-08T13:07:00Z`)
### Occurrences by type (soak-a, 2026-12-08T10:45:00Z → 2026-12-08T13:07:00Z, group=none)

| type | grp | started | completed | failed | lost | stuck | running | double | p50_ms | p95_ms | p99_ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| archive.restore | all | 36 | 36 | 0 | 0 | 0 | 0 | 0 | 4444 | 4914 | 4962 |
| cancel | all | 74 | 74 | 0 | 0 | 0 | 0 | 0 | 638 | 784 | 827 |
| child.session | all | 80 | 80 | 0 | 0 | 0 | 0 | 0 | 11537 | 20147 | 20638 |
| document.index | all | 61 | 61 | 0 | 0 | 0 | 0 | 0 | 93 | 182 | 259 |
| goal.continuation | all | 53 | 53 | 0 | 0 | 0 | 0 | 0 | 2627 | 3567 | 3928 |
| human.answered | all | 103 | 103 | 0 | 0 | 0 | 0 | 0 | 2340 | 4203 | 6662 |
| human.expired | all | 59 | 54 | 0 | 0 | 0 | 5 | 0 | 94 | 124 | 268 |
| knowledge.index | all | 45 | 45 | 0 | 0 | 0 | 0 | 0 | 6425 | 12731 | 13218 |
| recording | all | 26 | 26 | 0 | 0 | 0 | 0 | 0 | 6634 | 6860 | 6947 |
| schedule.calendar | all | 4 | 4 | 0 | 0 | 0 | 0 | 0 | 377 | 436 | 441 |
| schedule.calendar_tz | all | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 2864 | 2948 | 2955 |
| schedule.interval | all | 104 | 104 | 0 | 0 | 0 | 0 | 0 | 5187 | 9248 | 9506 |
| schedule.once | all | 63 | 61 | 0 | 0 | 0 | 2 | 0 | 308 | 470 | 2289 |
| schedule.overlap_buffer_one | all | 208 | 208 | 0 | 0 | 0 | 0 | 0 | 3686 | 9393 | 9838 |
| schedule.overlap_skip | all | 208 | 208 | 0 | 0 | 0 | 0 | 0 | 5206 | 8825 | 10306 |
| schedule.overlap_steer | all | 208 | 208 | 0 | 0 | 0 | 0 | 0 | 3753 | 9189 | 9893 |
| schedule.pause | all | 16 | 16 | 0 | 0 | 0 | 0 | 0 | 66 | 175 | 226 |
| schedule.pause_resume | all | 160 | 160 | 0 | 0 | 0 | 0 | 0 | 4900 | 9129 | 9428 |
| schedule.resume | all | 24 | 24 | 0 | 0 | 0 | 0 | 0 | 81 | 119 | 125 |
| title | all | 579 | 579 | 0 | 0 | 0 | 0 | 0 | 13341 | 21043 | 21909 |
| turn.followup | all | 1622 | 1622 | 0 | 0 | 0 | 0 | 0 | 26805 | 45390 | 47137 |
| turn.long | all | 122 | 121 | 0 | 0 | 0 | 1 | 0 | 265939 | 348897 | 351692 |
| turn.plain | all | 580 | 580 | 0 | 0 | 0 | 0 | 0 | 13335 | 21049 | 21929 |
| turn.sandbox | all | 280 | 280 | 0 | 0 | 0 | 0 | 0 | 8411 | 9476 | 10971 |
| wait.days | all | 2 | 0 | 0 | 0 | 0 | 2 | 0 | – | – | – |
| wait.hours | all | 19 | 2 | 0 | 0 | 0 | 17 | 0 | 2707 | 4273 | 4412 |
| wait.minutes | all | 141 | 133 | 0 | 0 | 0 | 8 | 0 | 3136 | 8380 | 8744 |

### Load actually offered (app database, all workspaces, 1-minute buckets)

| minutes | running_turns_avg | running_turns_max | turn_starts_per_s_avg | turn_starts_per_s_peak_minute | turns_started |
|---|---|---|---|---|---|
| 142 | 36.0 | 48 | 0.522 | 1.017 | 4446 |

### Stage and behaviour metrics (completed occurrences, ms)

| metric | grp | types | n | p50 | p95 | p99 | max |
|---|---|---|---|---|---|---|---|
| answerApiMs | all | human.answered | 103 | 118 | 378 | 627 | 670 |
| apiAcceptMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 258 | 492 | 1218 | 2720 |
| apiMs | all | document.index,knowledge.index,recording,turn.followup,turn.long,turn.plain,turn.sandbox | 2735 | 252 | 487 | 1214 | 2720 |
| cancelToStopMs | all | cancel | 74 | 638 | 784 | 827 | 876 |
| childDispatchMs | all | child.session | 80 | 386 | 586 | 1030 | 1122 |
| childTurnMs | all | child.session | 80 | 11537 | 20147 | 20638 | 20875 |
| contentArchivedMs | all | archive.restore | 36 | 13272 | 13709 | 13882 | 13970 |
| continuationDelayMs | all | goal.continuation | 53 | 1250 | 1553 | 2100 | 2660 |
| deletionMs | all | recording | 26 | 6634 | 6860 | 6947 | 6975 |
| dispatchMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 362 | 764 | 1659 | 3157 |
| expiryLatenessMs | all | human.expired | 54 | 94 | 124 | 268 | 371 |
| fireDelayMs | all | schedule.calendar,schedule.calendar_tz,schedule.interval,schedule.once,schedule.overlap_buffer_one,schedule.overlap_skip,schedule.overlap_steer,schedule.pause_resume | 955 | 4137 | 9241 | 9827 | 11480 |
| firstByteMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 985 | 1920 | 2037 | 2368 |
| modelLedgerMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 436 | 4805 | 5251 | 7145 |
| nominalToTurnStartMs | all | schedule.once | 61 | 931 | 1270 | 3665 | 6328 |
| parentWakeMs | all | child.session | 80 | 700 | 1006 | 1358 | 2337 |
| pauseApiMs | all | cancel | 74 | 108 | 173 | 223 | 303 |
| phase_client_publicationMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 11 | 15 | 23 | 128 |
| phase_credential_mintMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 0 | 1 | 2 | 115 |
| phase_historyMs | all | turn.followup | 1 | 1390 | 1390 | 1390 | 1390 |
| phase_model_preparationMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 32 | 4367 | 4554 | 5468 |
| phase_toolsMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 122 | 208 | 401 | 767 |
| queuedMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 0 | 0 | 0 | 0 |
| responseToResumeMs | all | human.answered,human.expired | 157 | 305 | 649 | 1456 | 1857 |
| restoreMs | all | archive.restore | 36 | 4444 | 4914 | 4962 | 4977 |
| retries | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 0 | 0 | 0 | 0 |
| startToModelMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 377 | 4750 | 5191 | 7101 |
| timerLatenessMs | all | wait.hours,wait.minutes | 135 | 3136 | 8378 | 8741 | 8795 |
| titleMs | all | title | 579 | 13341 | 21043 | 21909 | 22317 |
| ttfeMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2602 | 2145 | 6993 | 7835 | 10778 |
| turnMs | all | turn.followup,turn.long,turn.plain,turn.sandbox | 2603 | 19285 | 47575 | 311562 | 357760 |
| wakeToTurnMs | all | wait.hours,wait.minutes | 135 | 501 | 834 | 2133 | 2336 |

### API latency (exerciser client side, ms)

| op | calls | p50_wavg | p95_max_minute | p99_median_minute |
|---|---|---|---|---|
| send_message | 2022 | 244 | 2720 | 397 |
| create_session | 1143 | 342 | 2429 | 471 |
| human_input_answer | 103 | 150 | 670 | 125 |
| control_pause | 74 | 124 | 303 | 111 |
| control_resume | 74 | 112 | 205 | 104 |
| create_schedule | 62 | 165 | 443 | 161 |
| knowledge_drop | 61 | 125 | 429 | 110 |
| knowledge_save | 45 | 36 | 128 | 35 |
| archive | 35 | 146 | 517 | 137 |
| events_after_restore | 34 | 28 | 104 | 22 |
| unarchive | 34 | 192 | 1060 | 143 |
| recording_delete | 29 | 39 | 52 | 39 |
| recording_import | 28 | 78 | 294 | 60 |
| resume_schedule | 24 | 88 | 126 | 92 |
| pause_schedule | 16 | 70 | 238 | 153 |

### Postgres load (from 1-minute samples)

| samples | xacts_s_avg | xacts_s_max | stmts_s_avg | stmts_s_max | wal_kib_s_avg | wal_kib_s_max | conns_avg | conns_max | lock_waits_max | locks_not_granted_max | notify_queue_waits_max |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 141 | 371.0 | 607.5 | 1587.5 | 2363.3 | 956.2 | 3101.9 | 167.9 | 190 | 1 | 1 | 0 |

### What active connections wait on (1-minute samples; count of samples where seen, max at once)

| wait | samples_seen | max_at_once |
|---|---|---|
| Client:ClientRead | 38 | 10 |
| IO:WalSync | 14 | 1 |
| LWLock:WALWrite | 10 | 3 |
| LWLock:LockManager | 6 | 2 |
| Lock:transactionid | 1 | 1 |

### Hot tables: growth, dead tuples and autovacuum over the window

| rel | writes | live | dead | dead_pct | autovacuums | autoanalyzes | size_mib | growth_mib |
|---|---|---|---|---|---|---|---|---|
| session_tenancy_fenced_access_capabilities | 505574 | 0 | 895 | 100.0 | 90 | 90 | 0 | 0 |
| session_content_blobs | 218628 | 380914 | 3306 | 0.9 | 4 | 8 | 1251 | 638 |
| session_event_cursors | 115640 | 1822 | 365 | 16.7 | 89 | 2 | 4 | 2 |
| session_events | 114074 | 197958 | 363 | 0.2 | 4 | 9 | 247 | 143 |
| sessions | 68227 | 2005 | 213 | 9.6 | 88 | 1 | 24 | 12 |
| usage_allowance_capabilities | 38990 | 0 | 59 | 100.0 | 90 | 90 | 0 | 0 |
| session_turns | 15217 | 4984 | 495 | 9.0 | 16 | 31 | 16 | 9 |
| scoped_compute_capabilities | 11842 | 0 | 16 | 100.0 | 75 | 88 | 0 | 0 |
| session_usage_limit_capabilities | 11280 | 0 | 69 | 100.0 | 77 | 90 | 0 | 0 |
| usage_events | 10060 | 17897 | 0 | 0.0 | 2 | 8 | 24 | 14 |
| session_turn_credit_totals | 9639 | 9970 | 451 | 4.3 | 2 | 12 | 3 | 1 |
| scheduled_personal_resource_capabilities | 9098 | 979 | 10 | 1.0 | 17 | 21 | 1 | 0 |
| session_workflow_wake_outbox | 8970 | 1823 | 102 | 5.3 | 23 | 39 | 1 | 0 |
| maintenance_probe_session_workflow_wake_outbox | 8968 | 1823 | 106 | 5.5 | 23 | 39 | 0 | 0 |
| session_history_items | 8586 | 15179 | 60 | 0.4 | 3 | 8 | 39 | 21 |

### API, worker and Temporal CPU (cores) and memory (MiB) per workload (1-minute samples)

| workload | pods | cpu_avg | cpu_p95 | cpu_max | mem_avg | mem_max |
|---|---|---|---|---|---|---|
| opengeni-loadtest/fake-model | 4.0 | 0.026 | 0.029 | 0.031 | 91 | 101 |
| opengeni-loadtest/loadtest-prometheus | 1.0 | 0.054 | 0.057 | 0.160 | 334 | 543 |
| opengeni-loadtest/soak-exerciser | 1.0 | 0.023 | 0.027 | 0.028 | 36 | 76 |
| opengeni/opengeni-api | 2.0 | 0.146 | 0.174 | 0.194 | 763 | 893 |
| opengeni/opengeni-otel-collector | 1.0 | 0.008 | 0.010 | 0.011 | 46 | 47 |
| opengeni/opengeni-web | 1.0 | 0.000 | 0.000 | 0.000 | 5 | 6 |
| opengeni/opengeni-worker-control | 2.0 | 0.086 | 0.129 | 0.153 | 797 | 877 |
| opengeni/opengeni-worker-turns | 3.0 | 0.549 | 0.682 | 0.745 | 1909 | 2049 |
| opengeni-platform/opengeni-nats | 1.0 | 0.004 | 0.005 | 0.005 | 10 | 10 |
| opengeni-platform/opengeni-temporal-frontend | 2.0 | 0.099 | 0.116 | 0.123 | 126 | 130 |
| opengeni-platform/opengeni-temporal-history | 2.0 | 0.289 | 0.345 | 0.365 | 403 | 509 |
| opengeni-platform/opengeni-temporal-matching | 2.0 | 0.054 | 0.064 | 0.068 | 125 | 126 |
| opengeni-platform/opengeni-temporal-worker | 2.0 | 0.016 | 0.018 | 0.022 | 100 | 105 |

### Azure Monitor: flexible server (whole server, includes the soak ledger and Temporal)

| metric | unit | avg_of_avg | max_of_max | sum_total | points |
|---|---|---|---|---|---|
| cpu_percent | Percent | 23.63 | 65.36 | - | 29 |
| memory_percent | Percent | 62.28 | 72.29 | - | 29 |
| iops | Count | 155.95 | 265 | - | 29 |
| read_iops | Count | 0.00 | 0 | - | 29 |
| write_iops | Count | 154.81 | 213 | - | 29 |
| disk_iops_consumed_percentage | Percent | 29.86 | 41 | - | 29 |
| disk_queue_depth | Count | 0.00 | 0 | - | 29 |
| active_connections | Count | 172.67 | 207 | - | 29 |
| storage_percent | Percent | 8.80 | 9.57 | - | 29 |
| storage_used | Bytes | 11810943653.96 | 12834865152 | - | 29 |
| network_bytes_egress | Bytes | 32802043.91 | 110262893 | - | 29 |
| network_bytes_ingress | Bytes | 42901395.38 | 116590363 | - | 29 |
| maximum_used_transactionIDs | Count | 1234477.46 | 2128906 | - | 29 |
| tps | Count | - | 535.27 | 1055.35 | 29 |
| xact_commit | Count | 1583.44 | 16058 | 2143154 | 29 |
| numbackends | Count | 24.75 | 100 | 33532 | 29 |
| deadlocks | Count | 0.00 | 0 | 0 | 29 |
| tup_inserted | Count | 1162.86 | 23593 | 1577043 | 29 |
| tup_updated | Count | 1296.83 | 11177 | 1754861 | 29 |
| tup_deleted | Count | 555.96 | 18202 | 740245 | 29 |

### Stuck-work scan (max over the window)

| check | max_seen | samples_nonzero | samples |
|---|---|---|---|
| human_input_overdue_5m | 0 | 0 | 29 |
| schedule_runs_stuck_10m | 0 | 0 | 29 |
| sessions_running_without_turn_30m | 0 | 0 | 29 |
| turns_queued_10m | 0 | 0 | 29 |
| turns_running_30m | 0 | 0 | 29 |

### Lost, stuck and failed occurrences (latest 30)

| id | type | status | started_at | detail |
|---|---|---|---|---|

