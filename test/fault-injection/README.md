# Postgres orchestrator fault injection

A seeded, randomized fault-injection harness for the Postgres orchestrator
(`docs/postgres-orchestrator.md`): its session coordinator, turn dispatch,
leases, fencing, wake outbox and NOTIFY, pg-boss jobs, durable timers, the
global cutover flip, per-workspace engine moves and the stuck-work checker. It is black-box: real `apps/api` and worker processes
(control and turn roles) configured only through their environment, faults
applied from outside (signals, a TCP proxy, Docker networking), and checks
made only from SQL, the harness's own record of what it sent and a fake
model's ledger. Nothing in the engine is changed or hooked.

## Pieces

| File | Role |
| --- | --- |
| `run.ts` | CLI: services, cluster, workload, fault plan, supervisor, continuous and final checks, summary |
| `cluster.ts` | API, control and turn processes (`Bun.spawn`), restart, signals, an MCP balancer over the live APIs |
| `worker.ts` | A real worker process: the production worker service (`createOpenGeniWorkerService`: orchestrator runtime, pg-boss lanes, schedule tick, cadences) with the ledger model as its model, without the HTTP listener |
| `ledger-model.ts` | The fake model. User messages carry a directive `FI[key=… ms=… kind=plain\|wait wait=…]`; the model streams for `ms` and answers `ACK <key> <nonce>` (a `wait` first calls `wait_for_input`, a durable timer). Every call is appended to a per-process JSONL ledger with its nonce and the activity identity (activity id, run id, attempt) the engine gave it |
| `proxy.ts` | One TCP proxy route per process in front of PostgreSQL: latency, partition (bytes held, connections kept), refuse, reset (all connections or only the LISTEN connection) and dropping NOTIFY deliveries |
| `workload.ts` | Seeded session actors: messages, bursts that queue, timer waits, pause/resume, cancels, jobs (scheduled tasks run by a manual trigger or a one-shot schedule) |
| `faults.ts` | The seeded fault plan and its executor (global flips through `CutoverActuator`, workspace moves through `WorkspaceMover`) |
| `moves.ts` | Per-workspace moves with the operator script `scripts/operator/orchestrator-workspace-engine.ts` |
| `invariants.ts` | The invariants, continuous and at quiescence, and the violation dump |
| `stuck-log.ts` | The engine's stuck-work checker cases from the worker logs, attributed to faults |
| `netcut.ts` | The mid-turn network cut of a containerized turn worker |
| `services.ts` | External services (a fresh database per run on a server you run) or the integration suites' compose services |
| `diagnostics-preload.ts` | Preloaded into every process (`bun --preload`): writes the full reason of an unhandled rejection or uncaught exception to the process log before the process's own fatal handler runs, keeping the runtime's default exit when the process has no handler |

## Faults

Planned up front from the seed (`plan.json`), at random gaps, against random
processes or all of them:

- `kill`: SIGKILL, restart after a random delay.
- `pause`: SIGSTOP, mostly longer than the turn and session leases (a zombie
  whose late writes must be fenced), sometimes shorter; then SIGCONT.
- `listen_reset`: reset only the process's LISTEN connection
  (`application_name` `opengeni-orchestrator-listen`): hints sent while it
  reconnects are lost.
- `notify_drop`: drop NOTIFY deliveries to a process for a while, the LISTEN
  connection staying up (silently lost wakes).
- `pg_latency`: added latency per database round trip (20 ms to 1.5 s).
- `pg_partition`: hold all database traffic of a process, shorter or longer
  than the leases.
- `pg_reset`: reset every database connection of one or all processes.
- `pg_outage`: the database refuses and resets everyone for a while.
- `cutover_flip` (`--cutover`): the global flip of the cutover procedure:
  restart one process or all of them, rolling, with the other primary
  (`OPENGENI_ORCHESTRATOR=temporal|postgres`, drain on, Temporal reachable).
- `workspace_move` (`--moves`): move one workspace to the other engine with
  the operator script (`orchestrator-workspace-engine.ts move <id>
  postgres|temporal`, docs/postgres-orchestrator.md §3.1), under load and
  sometimes before its previous move settled. With `--moves` every process
  starts as the deployment default (`OPENGENI_ORCHESTRATOR=temporal`,
  `OPENGENI_ORCHESTRATOR_DRAIN=auto`, Temporal reachable); the workload uses
  the default workspace, which is never listed, and three more, one of which
  starts moving to Postgres right away. With `--cutover` too, global flips
  run next to the moves as round trips: one process or all of them (rolling)
  to the Postgres primary, held for 30 s to 3 minutes, then back (a cutover
  rolled back). While any process runs the Postgres primary the workspace
  list is ignored (docs/postgres-orchestrator.md §3.1), so a move is only
  expected to settle once every process is back on the default.

Flips and moves are operations, not faults, but they share the schedule so
they race the faults and the workload. Faults on one process never overlap
(a move holds no process); a process that dies on its own is restarted by
the supervisor and counted as an unexpected exit. The long profile keeps
the last 12 minutes of every hour calm: no fault starts.

## Invariants

Checked every minute while faults run (fencing, stuck suspects) and in full
once faults stop, the workload stops and everything had a bounded time to
settle:

- **No lost turn.** Every accepted message exists once and has exactly one
  turn, which completes (it may end cancelled only if the workload paused or
  cancelled its session); its reply is committed exactly once (for a timer
  message, by the turn the timer wakes). Every accepted job runs once and its
  turn answers once (a run skipped because the workload paused the session
  is allowed).
- **No double execution.** No message has two turns or two committed
  replies; every committed reply comes from a model call in the ledger made
  under the attempt that committed it; no attempt commits a `current` event
  after a newer attempt of its turn started (late writes must be
  `late_rejected`); no two model calls for one message overlap unless one of
  their processes was under a fault that could cost it its lease.
- **No stuck work.** Once faults stop, within the settle bound (counted from
  the later of the end of faults, the last open timer's deadline and the
  expiry of a pg-boss job a killed worker still holds, which is when pg-boss
  may first retry it): no non-terminal turn, no expired orchestrator
  session lease that nobody took over, no overdue session timer, no
  unprocessed turn dispatch, no overdue wake outbox row, no pg-boss job left
  created/retry/active, no agent wait past its deadline that did not wake its
  session, no workspace move left unsettled.
- **No stuck-work repair without a fault.** The engine's stuck-work checker
  (docs/postgres-orchestrator.md "Stuck work") logs every case it finds
  (`Postgres orchestrator stuck work: kind=… action=…`). Each case is
  attributed to the faults, crashes and flips active from a lookback (the
  longest lease plus 60 s) before the item became overdue up to the report.
  A repair (any action except `none` with reason `resolved`) with no fault
  to blame, in a calm window, during the settle phase or caused only by a
  workspace move, is a violation. Every case is listed in `stuck-work.json`
  with what it blamed, and counted by kind, action and cause in the summary
  (`engineStuckWork`).

Each violation is written to `violations/NNN-<kind>.json` with a minimal
timeline: the harness events around it, the ledger calls for its message,
and the session's turns, attempts, events, orchestrator row and dispatches.

Known behaviours are reported under `knownFindings` without failing the run
(`--strict` fails on them). See `RESULTS.md` for each.
A message answered twice is a violation: `rerun_after_committed_reply` when a
recovered attempt ran the model again although the turn's reply had reached
its conversation history (the recovered attempt settles the turn with that
answer instead), `reply_committed_twice` when it is not a re-run.

- `rerun_before_reply_history`: an attempt's reply was shown
  (`agent.message.completed` commits with the response's usage) and the
  attempt died before the reply reached the turn's conversation history (the
  SDK adds the response's items to its history after that commit). Recovery
  has no committed answer to settle with, so the next attempt runs the model
  again and the session shows two replies.

- `wait_timeout_after_failed_wait`: a turn's `wait_for_input` call armed
  the session's wait, but the model saw the call fail (an interrupted
  attempt's "side-effect outcome is unknown", or a failed write whose
  commit landed), so it answered instead of waiting. The wait belongs to the
  logical turn and still fires, and the session wakes for one more turn.
- `wait_timeout_after_recovered_wait`: the same, but the call succeeded:
  the attempt was interrupted after the wait was armed and before the turn
  ended, and the recovered attempt ran the model again from the committed
  history (which shows the wait as started) instead of ending the turn, so
  the model answered, and the wait still fired.
- `completed_as_budget_exhausted` is no longer a known finding: a database
  error (such as a connection reset) during the credit check before a model
  call used to be treated as a budget stop, so the turn (or the turn a
  timer woke) completed with `segmentLimit: budget_exhausted` and no reply.
  The check now stops only on a refusal, so the kind fails the run.
- `once_due_before_saved`: a run-once scheduled task whose `runAt` was no
  more than 2 s after the task was saved (a slow create under faults) never
  runs: Temporal discards a time before its scheduler starts, the Postgres
  engine one before the save, and the API accepts any `runAt`.

An unexpected process exit is listed in the summary
(`unexpectedProcessExits`) and its reason is in the process log (see
`diagnostics-preload.ts`). A failed run on external services keeps its
database and prints its name; drop it by hand afterwards.

## Running

Every run prints its seed and a replay command, and writes
`<run-dir>/<scenario>-<profile>-seed<seed>-<time>/` with `summary.json`,
`plan.json`, `timeline.jsonl`, `violations/`, the process logs and the
ledger. The exit code is 0 when every invariant held, 1 on violations and 2
on a harness error.

Short (CI, about 10 minutes; the integration suites' compose services):

```sh
bun test/fault-injection/run.ts --profile short --services compose
```

CI runs exactly this with the fixed seed `--seed 1`, blocking, only for a
change to the orchestrator, its migrations or this harness
(`faultInjectionRequired` in `scripts/ci/impact.ts`: `packages/orchestrator`,
`apps/*/src/orchestrator`, `test/fault-injection`, the shared workflow step
lists and activity options in `packages/core`, any other non-test source that
imports `@opengeni/orchestrator` or an `orchestrator/` directory or names an
orchestrator table, any migration that touches one (`orchestrator_*`,
`opengeni_jobs`, `scheduled_task_fire*`, `scheduled_task_orchestration*`), or
an unknown change set; `scripts/ci/impact.test.ts` checks every importer is
selected):
`orchestrator-fault-injection` in Batch CI (`ci.yml`, required by the final
`test` aggregate; the image gate does not wait for it) and `fault-injection`
in PR CI (`pr-ci.yml`, required by the `PR CI` aggregate). Random seeds run
nightly on main, report-only
(`.github/workflows/orchestrator-fault-injection-nightly.yml`). On failure
the run directory is uploaded as an artifact. A failed night opens the GitHub
issue "Orchestrator fault injection (nightly) failed" (or comments on it if
it is still open) with the run link, which notifies the repository's
watchers; the next passing night closes it.

Long, against services you run (the dev VM uses `fault-pg` on PG17,
`fault-nats` and `fault-temporal`):

```sh
export FAULT_PG_URL=postgres://postgres:<password>@127.0.0.1:15600/postgres
export FAULT_NATS_URL=nats://127.0.0.1:15601
export FAULT_TEMPORAL_HOST=127.0.0.1:15602   # for --cutover
bun test/fault-injection/run.ts --profile long --duration 8h --cutover \
  --ports 15610-15699 --run-dir /w/fault/runs
```

Per-workspace moves next to the global flips (the deployment default stays
Temporal; needs Temporal):

```sh
bun test/fault-injection/run.ts --profile long --duration 8h --moves --cutover \
  --ports 15610-15699 --run-dir /w/fault/runs
```

`--moves --faults workspace_move` runs moves alone, a move every few seconds
with no fault: every stuck-work repair is then a violation.

Each run provisions the cluster-wide `opengeni_app` login role with its own
password, so do not point other suites at the same PostgreSQL server while
a run is live: the shared test harness (`@opengeni/testing/shared-pg`) sets
that role's password to its own, and the run's processes then fail
authentication (SQLSTATE 28P01).

Replay a seed with the printed command (`--seed N` and the same profile,
duration and flags). The plan and the workload's choices are the same for a
seed; process timing is not, so a replay reproduces the same fault sequence
and workload against the same code, not the same interleaving.

Other options: `--faults kill,pause` (only these types; `none` for a
baseline), `--turn-lease-ms` (default 15000, the shortest the engine allows,
so leases expire often), `--keep-database`, `--verbose`, `--strict`.

### Network cut

Needs Docker, the services on a Docker network (`fault-net` by default) and
passwordless `sudo` for `nsenter`:

```sh
bun test/fault-injection/run.ts --scenario netcut --iterations 3 \
  --ports 15610-15699 --run-dir /w/fault/runs
```

The victim turn worker runs in a container (`fault-netcut-victim-<pid>`,
the repository and `bun` mounted, the database and NATS reached directly on
the Docker network); a rescuer turn worker, a control worker and an API run
on the host. Each iteration runs three cases, alternating the cut method
between an iptables DROP in the container's network namespace (a silent
black hole) and `docker network disconnect`/`connect` (the interface goes
away):

- `short`: the cut (0.4 × the turn lease) lands mid-stream; the victim must
  keep the turn and finish it after the network returns.
- `long`: the cut (3 × the turn lease) outlives the lease; the coordinator
  must recover the turn onto the rescuer, and when the victim comes back its
  late writes must be rejected. The victim's model call finishes during the
  cut, so its reply is ready but cannot be sent.
- `zombie`: as `long`, but the victim's model call outlasts the cut, so the
  victim is still running the turn when its lease runs out. Same checks,
  plus when the victim stops on its own (`cutToVictimStoppedMs`,
  `victimStoppedBeforeRestore`); this is measured, not asserted.

Each case checks one completed turn and one committed reply (by the
expected worker), no accepted late write of the cut-off attempt, and the
client's SSE stream (it sees the turn complete once and the committed reply
once, in order, up to the last committed event). The cut is a `netcut` fault
window on the victim, so its model call overlapping the rescuer's (the
zombie) is expected; only its writes must be fenced. After a long cut the
client keeps following until the coordinator records the old attempt
quiesced, which must happen. It measures, from the cut, the old dispatch
declared lost, the replacement dispatch started, the rescuer's model call
(takeover) and the turn's completion; and from the restore, the turn's
completion, the first rejected late write and the old attempt's
quiescence. Results go to `netcut.json`.

Environment: `FAULT_DOCKER_NETWORK`, `FAULT_NETCUT_PG` (`fault-pg:5432`),
`FAULT_NETCUT_NATS` (`nats://fault-nats:4222`), `FAULT_NETCUT_IMAGE`
(`ubuntu:24.04`), `FAULT_NETCUT_CONTAINER_PREFIX` (`fault-netcut`).
