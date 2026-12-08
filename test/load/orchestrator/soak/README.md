# Continuous soak exerciser (pre-merge soak of the Postgres orchestrator)

One in-cluster pod (`soak-exerciser`, namespace `opengeni-loadtest`) runs every
workflow type Opengeni has, through the public API, forever, at a realistic 1x
rate spread over 8 test organizations. Every occurrence is recorded in the
`soak` database on the test flexible server (never the app database) and
judged by an invariant checker: started, completed, failed, lost, stuck,
double, headline latency and per-stage metrics. Because the ledger lives in
Postgres, the exerciser and the product can be redeployed at any time; hour-
and day-long timers and schedules are picked up again.

Environment: resource group `rg-opengeni-pgorch-soak` (North Europe), built by
the repo's Terraform (`deploy/terraform/azure`, tfvars `azure/soak-env.tfvars.json`)
and Helm chart; profile `profiles/soak.env`. Nothing is publicly exposed: reach
the API, Grafana-less Prometheus and the databases through `kubectl
port-forward` or the `loadtest-tools` pod (`psql_tools` in `lib/sql.sh`).

Results: [`RESULTS-soak-temporal-baseline.md`](RESULTS-soak-temporal-baseline.md) (Phase A).

## Run

```bash
set -a; . profiles/soak.env; set +a      # HARNESS_STATE_DIR must hold env + tenants.json
SOAK_RUN=soak-a SOAK_RATE=1 soak/deploy.sh   # start or update (idempotent)
kubectl -n opengeni-loadtest logs deploy/soak-exerciser -f
SOAK_RUN=soak-a soak/report.sh [since] [until] > report.md   # Markdown tables
soak/deploy.sh stop                          # scale the exerciser to zero
```

Knobs (env of `soak/deploy.sh`): `SOAK_RUN` (label; a new label starts a new
report scope, old occurrences keep being checked), `SOAK_RATE` (multiplier of
every scenario's rate; 0 = only checks), `SOAK_SCHEDULES=0` (do not create the
persistent schedules), `SOAK_SKIP` (comma list of scenario types),
`SOAK_SANDBOX` (`opensandbox` or `none`), `SOAK_PG_WORKSPACES` and `ENGINE_SQL`
(Phase B, below). One occurrence on demand, from inside the pod:
`bun /app/exerciser.ts once turn.sandbox`.

## Redeploy a new image tag

```bash
images/build-and-push.sh <sha>                       # on the dev VM over ssh; TARGETS="api worker web sandbox"
IMAGE_TAG=<tag> deploy/deploy.sh                     # Temporal (default); SANDBOX_BACKEND=opensandbox from the profile
SOAK_RUN=soak-a soak/deploy.sh                       # re-push exerciser + fake model; keeps the ledger
```

Deploy from a worktree at the same commit as the images (`deploy.sh` uses that
commit's chart and generators). The runtime Secret is rewritten and the app
deployments are restarted when it changes.

## Coverage: what is real and what is simulated

| Scenario (occurrence type) | Product workflow(s) | Real behaviour | Simulated / not exercised |
|---|---|---|---|
| `turn.plain` (new chat) + `title` | sessionWorkflow, sessionTitleWorkflow | API create, dispatch, turn worker, streamed answer read over SSE (TTFE), title | model is the fake OpenAI-compatible server |
| `turn.followup` (bulk), `turn.long` (3–6 min stream) | sessionWorkflow | follow-ups in long-lived chats, SSE first event | fake model |
| `turn.sandbox` | sessionWorkflow + sandbox lifecycle (OpenSandbox on the AKS sandbox pool) | real sandbox create/resume and a real `exec_command` | – |
| `human.answered`, `human.expired` (2–15 min) | sessionWorkflow human input | request, answer through the API or system expiry, resumed turn | – |
| `wait.minutes` (1–15 min), `wait.hours` (1–6 h), `wait.days` (24–50 h) | sessionWorkflow timers, wake dispatcher | `wait_for_input` timer, wake, follow-up turn; timer lateness | – |
| `child.session` | session_create tool, parent wake | child session runs; parent woken by the child result | – |
| `goal.continuation` | goal continuation wakes | `goal_set`, automatic continuation turn, `goal_complete` | – |
| `cancel` | pause/quiesce of a running turn, resume | stop mid-stream, resume, re-run completes | – |
| `archive.restore` | sessionArchiveRequestWorkflow, sessionArchiveRestoreWorkflow | archive (content archived to blob), restore, history readable | – |
| `knowledge.index` | knowledgeIndexingWorkflow | entry save → index job ready | embeddings from the fake model |
| `document.index` | documentIndexWorkflow | knowledge drop → parse, chunk, embed, ready | embeddings from the fake model |
| `recording` | recordingImportedSummaryWorkflow, recordingDeletionWorkflow | transcript import, deletion | no audio: live capture, transcription and speaker scan are not exercised; the summary chat is skipped by product policy (`no_subscription`: summaries only run on subscription models) |
| `schedule.once` | scheduledTaskFireWorkflow | one-shot task, fire delay, fired chat's turn | – |
| `schedule.interval`, `schedule.calendar` (6 per workspace), `schedule.calendar_tz` (Europe/Oslo) | scheduledTaskFireWorkflow | every nominal fire judged: fired once, missed, doubled, delay | – |
| `schedule.overlap_skip` / `_buffer_one` / `_steer` | overlap policies on an existing chat | 5-minute interval into a chat whose turn streams 7 min | a policy-skipped fire counts as completed (`skippedByPolicy`) |
| `schedule.pause_resume` (+ `schedule.pause`, `schedule.resume`) | schedule pause/resume | paused 15 min of every hour; no fires while paused | – |
| background (sampled every 5 min from Temporal visibility) | sessionStorageMaintenance, fileUploadReaper, sessionWorkflowWakeDispatcher/Maintenance, sandbox checkpoint/reaper, site auth maintenance, transient object deletion | run on their own schedules under load | only sampled (counts, durations), not judged per occurrence |
| account deletion | accountDeletionWorkflow | – | not exercisable: `/v1/me/account-deletion` needs a managed sign-in human identity; configured (access-key) deployments have none. Needs a test identity provider and a throwaway signed-in user. |
| browser, video generation, rig verification, org agent publish | browser*/videoGeneration/rigVerification/orgAgentPublishMove | – | not exercised (no browser backend or media provider in the test environment) |

Billing is disabled in configured mode, so the test organizations have no
real credit balances; credit metering and spend limits are not part of the
soak.

## Invariants (the checker)

- **Lost**: past its deadline without the product making progress.
  **Stuck**: progressed (turn running, answer sent, archive requested) but never finished.
- **Double**: two turns for one message, two completed attempts, more first
  model requests than attempts (from the fake model's durable ledger,
  `soak.model_requests`), a timer that finished twice, a schedule nominal time
  that fired twice. A recoverable failure and its retry is a retry
  (`retries` metric), not a double.
- **Schedules**: every nominal fire time of every persistent schedule (minus
  paused windows) gets one occurrence 10 minutes after it is due: completed
  (fired once; `fireDelayMs` = fired_at − nominal), lost (missed) or double.
- **Stuck-work scan** (every 5 min, app DB, read-only): queued turns older than
  10 min, running turns not updated for 30 min, overdue pending human input,
  schedule runs stuck queued, sessions running without an active turn.

## Metrics

Per occurrence (`soak/report.sh` → "Stage and behaviour metrics"): `apiAcceptMs`
(stage 1), `queuedMs`, `dispatchMs` (message → turn.started, stages 1–5),
`phase_*Ms` (turn startup phases: sandbox, tools, context; stage 6),
`startToModelMs` (turn start → first model request, stage 7), `firstByteMs`,
`ttfeMs` (send → first streamed delta at the client, stage 8), `turnMs`,
`timerLatenessMs`, `wakeToTurnMs`, `expiryLatenessMs`, `responseToResumeMs`,
`cancelToStopMs`, `parentWakeMs`, `continuationDelayMs`, `fireDelayMs`,
`nominalToTurnStartMs`, `deletionMs`, `contentArchivedMs`.

Samples (table `samples`): `api` (client-side API latency per operation each
minute), `db` (transactions, statements, WAL bytes, connections by
application, lock waits), `resources` (CPU cores and memory per workload from
the in-cluster Prometheus/cAdvisor: API, control and turn workers, Temporal
services, fake model), `stuck`, `workflow_types` (Temporal visibility or the
Postgres job queue). `soak/report.sh` adds Azure Monitor for the flexible
server (CPU, IOPS, connections, storage) over the report window.

## Phase B (mixed mode): what changes

Nothing in the exerciser; only configuration:

1. Build and deploy the new head (above). Temporal stays the default.
2. Tell the exerciser how to read a workspace's engine:
   `ENGINE_SQL='select <engine column> from <table> where workspace_id = $1' SOAK_PG_WORKSPACES=lt-tenant-000,lt-tenant-001 soak/deploy.sh`.
   Every occurrence then records the engine at start (`detail.engineAtStart`)
   and at completion (`engine`), and the cohort (`pg` or `control`).
3. Move workspaces while work runs:
   `MOVE_CMD='<the PR switch, using $WS and $ENGINE>' ENGINE_SQL=... soak/move.sh lt-tenant-000 postgres`
   (and back with `temporal`). Each move is recorded as an `engine.move`
   occurrence with in-flight work before and after and the switch time.
4. Compare: `GROUP=cohort soak/report.sh` (Postgres workspaces against the
   Temporal ones), `GROUP=move soak/report.sh` (work that spanned a move,
   `temporal>postgres`, `postgres>temporal`).
5. Track the PR's stuck-work checker: `STUCK_PROMQL='sum(<metric>)' soak/deploy.sh`
   adds `product_stuck_work` to every stuck-work sample (the in-cluster
   Prometheus scrapes annotated app pods). `PG_JOBS_SQL` overrides the
   Postgres job-queue sampling query if the PR's table names differ.
