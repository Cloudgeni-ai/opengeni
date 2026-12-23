# Pause, Steer, Cancel and physical cancellation

Control revisions, interruptions, and proving that cancelled work really stopped. Part of the [run lifecycle](../run-lifecycle.md).

## Control revisions

Workspace control revisions never move backwards. Migration 0505 repairs heads
behind retained control events by advancing only the revision, preserving pause
state, timers and event history. Fresh browser streams start at that head; old
pause/resume events must not replay as current UI invalidations on every load.

## Resume and waiting workflows

An authorized explicit Resume clears the selected session's block and commits
a new wake, even when inference control was already active. A newly accepted
Send or Steer (including Steer on an existing queue row) also rechecks; an
ordinary Send does not become Steer merely because admission is blocked.
Neither action grants missing authority or
changes earlier accepted snapshots. Repair authority through its normal
authorized lifecycle, then explicitly recheck; authority changes alone are not
a polling trigger. Pause and cancellation remain independent controls.
Only malformed non-database state and permanent claim invariants are terminal.
Retryable and rolling-legacy unknown failures record a
delayed `session_workflow_wake_outbox` revision and return an explicit
`unclaimed` result; new workflow histories retain the logical turn, back off
exponentially to a one-minute ceiling, and re-peek durable work. User/queue,
control, accepted approval, and capacity signals all interrupt that timer,
including signals received while activity execution or failure settlement is
in flight. A permanent failure atomically fails the exact still-runnable turn
(or the session-level
compaction/internal-update obligation), session, events, maintenance, and child
terminal outbox without fabricating an attempt row or looping. Raw SQL and
invariant messages never enter workflow history.

The workflow's approval/human-input wait (`approval-wait` peek) baselines its
wake counters from before the peek that chose it, behind
`session-approval-wait-pre-peek-baseline-v1`. A decision can commit after the
peek read PostgreSQL but before the workflow handles the peek result; its
signal is then already counted, and a post-peek baseline would wait forever on
an untimed wait (the API's signal marks that wake revision delivered, so the
outbox does not resend it). A signal that lands mid-peek now costs one extra
peek. Histories recorded without the marker keep the post-peek baseline, so a
workflow already parked that way stays parked until its next wake.

The two other peek-chosen waits with a far deadline use the same pre-peek
snapshot: a `capacity-wait` (until the provider's reset; its interruption
baseline too, so Pause/Steer wins at once) behind
`session-capacity-wait-pre-peek-baseline-v1`, and the recovering turn's
durable backoff behind `session-recovery-backoff-pre-peek-baseline-v1`. The
short waits (input-wait, sandbox lifecycle, unavailable attempt) already close
against the pre-peek `closeSignalVersion` and are bounded.

## Pause and Resume commands

Pause/Resume command persistence distinguishes `changed`, `unchanged`, and
`replayed` before allocating a control revision. A fresh Pause is unchanged
only when the selected direct recursive blocker is already represented, no
newer descendant run override must be invalidated, every live attempt is
already covered by an actionable Pause interruption, and no adopted command is
still running. A fresh Resume is unchanged only when the selected branch has no
undefeated blocker and every currently continuable descendant already has an
undelivered workflow wake; otherwise it advances the override and repairs wake
delivery. Workspace Pause/Resume applies the same rules across the workspace.
An unchanged result writes only its operation receipt: no control revision,
control/session event, audit event, child notice, interruption, command stop,
or workflow wake. Reusing that exact operation key remains `replayed`, not
`unchanged`.

If provider failure races with an accepted exact-attempt Pause or Steer, that
control request owns the attempt: recovery returns stale and the normal
settlement/quiescence path completes the transition. The workspace-control lock
also orders the opposite race safely—if recovery commits first, the subsequent
Steer immediately supersedes the now-ownerless recovering turn.
Terminal Cancel uses the same exact-attempt interruption fence but settles the
live turn as `cancelled`, marks the selected session and every existing
descendant terminal, and drains their queued/non-running work in the same
transaction. The workspace-control lock orders concurrent prompts and child
creation around that terminal write, so no work can appear behind the final
empty snapshot. A cancelled ancestor permanently rejects Send, Steer, Resume,
and new descendants. The cancellation transaction also advances the durable
workflow wake for every affected session, including an approval or capacity
wait with no live attempt, so the terminal row cannot leave a Temporal workflow
parked indefinitely. When the selected root is a child, the same transaction
also enqueues one deduplicated `child_terminal_result` with status `cancelled`
for its surviving parent and copies the causal parent-turn delegation snapshot;
cancelled descendants do not notify parents inside the same terminal subtree.
Terminal results are not the only child lifecycle notice. Behind
`OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED`, the child's own lifecycle
transactions also enqueue one dedupe-keyed outbox row for the parent when the
child freezes in `requires_action` (`child_requires_action`, immediate wake
class, bounded question previews and approval ids), when such a request is
answered, skipped, expired, decided, or cancelled
(`child_requires_action_resolved`), when a human/API/agent pauses the child
directly (`child_paused`), when a long capacity wait is armed
(`child_waiting_capacity`, immediate, with `resetsAt`), and when the child
records goal progress (`child_progress`); the resolution, pause and progress
notices are `deferred` (pending row + event, no wake, delivered with the next
claim). Each producer takes the child-lifecycle lock
prefix (the parent session row is locked with the child) and the worker delivers
the row right after the producing commit; the reaper covers crashes. See
[`durable-agent-inputs.md`](../durable-agent-inputs.md).

## Physical cancellation

Control settlement and physical cancellation are deliberately separate
boundaries. A receipt-gated v2 workflow first atomically settles the exact
interruption and closes the attempt in Postgres, fencing every
model/tool/history/UI write. Only after that transaction commits does it request
Temporal cancellation using `TRY_CANCEL`; it does not await the activity
promise. Histories without the `session-attempt-quiescence-v2` patch retain the
v1 WAIT/fallback command order only for deterministic replay; new workflow runs
never select that path, and the current activity still writes the authoritative
receipt. Temporal cancellation,
completion, or failure is transport state and can never prove that a sandbox
process or parallel tool operation stopped. The turn activity heartbeat timer
and worker SDK throttle share a 500 ms bound, leaving the unchanged four-second
live control budget for physical writer drain and receipt-gated replacement
admission independently of the two-minute heartbeat timeout.
Each streamed SDK event read uses Temporal's activity cancellation signal with
one listener that is removed when the iterator advances. Never race every event
against `Context.cancelled`: that promise intentionally never settles on normal
completion and would retain one losing promise reaction per token/event for the
activity lifetime.

The dying `runAgentTurn` activity owns physical proof. It cancels the exact
turn's tool/sandbox controller, waits for all controller-owned operations to
quiesce, stops and drains attempt-owned Git, Codemode, and generic
run-credential renewal/materialization writes, and immediately writes
`session_turn_attempts.quiesced_at` before
attempt-qualified credential deletion, cache, recording, provider, lease, or
workspace housekeeping. The
receipt, its `session.queue.changed` event, the session queue/sequence update,
and the exact `session_workflow_wake_outbox` revision commit in one retryable,
idempotent transaction. The commit returns that exact still-undelivered wake;
the activity immediately attempts its `signalWithStart` before NATS fanout, and
the durable outbox retains the same revision for bounded repair if transport
fails or the worker dies after commit. Provider completion and batch flushes
that ignore
cancellation are detached with rejection handlers; all later housekeeping is
attempt-fenced and detachable. While either logical interruption or the exact
physical receipt remains pending, `effectiveControl.settlement` stays typed as
`stopping` and reports `attemptCount`, `interruptionPendingCount`, and
`quiescencePendingCount`; Resume does not clear or bypass that receipt gate.
Hosted POSIX process cancellation still validates the exact PID, process group,
and randomized command token before signalling; it reads those facts through
`ps` when available and Linux `/proc` when a minimal image omits procps. Missing
or malformed identity remains fail-closed. An explicit `tty:false` command keeps
pipe-mode stdin/stdout/stderr and never receives terminal control bytes during
cancellation; the same marker-bound process-group TERM/KILL proof remains
authoritative. Omitting `tty` preserves the existing interactive default. A
durably retained command performs marker read, token/PGID validation, TERM/KILL,
and group-absence proof in one bounded in-box helper on its exact pinned backend,
then enters one exact provider-session settlement phase. Inconclusive identity,
transport failure, or a still-live group retries that same idempotent proof and
keeps admission closed; the ordinary path does not serialize one provider round
trip per signal and poll.
Modal turn-owned exec starts use isolated command-router handles. If cancellation
arrives before `TaskExecStart` returns a provider session id, the controller
closes only that pending handle, reattaches the same sandbox for control, writes
the invocation's randomized in-box tombstone, and terminates only a marker whose
PID/PGID command line contains the same token. The wrapper publishes its marker
before checking the tombstone, so a late accepted start cannot execute user code;
the fence still waits for both exact process-group absence and the original
provider promise to settle. Timeout, missing marker, and transport failure remain
non-proof. If that original start instead registers a process on its exact
retained route, pending-start cleanup hands off to the retained process's
physical cancellation and settlement fence. It must not retry a new ordinary
mutation after that handoff, since Steer may already fence ordinary admission.
A rejected or rendered transport error, or an unretained numeric session id,
does not authorize this handoff. An already-issued proof helper has its own
physical fence, independent of the original start's registration: a running
receipt or typed retained-outcome-unknown fault is joined through empty control
reads on that helper's exact retained route, or exact durable terminal proof.
The helper is never relaunched or cancelled with the original command's marker.
Generic rejection, rendered errors, and unretained helper locators remain
outcome-unknown and keep quiescence closed; only typed non-dispatch/rejection
or call-scoped proof from routing's pre-provider admission-refusal boundary
permits retrying the tombstone helper. Routing preserves the original refusal
error and reports proof separately for that invocation only; an error name,
message, or the same error thrown after provider dispatch is never proof. A
run-credential or Codemode-token command decorator preserves trailing invocation
options unchanged, including that callback, through the production session chain.
Routing consumes the callback at admission and never passes it to the provider. A
refused helper releases only its own join, not the original retained process's
physical/durable settlement fence, and later trusted registration stops its
ordinary-helper retries. The queue/chrome projection renders this
period as stopping previous
work (or current work under Pause), never as a first-step wait or a completed
direction change.

Model-facing shell waits preserve that same cancellation boundary without
making the model poll it. `exec_command` and `write_stdin` divide the requested
wait window into provider calls of at most 250 ms, checking the turn fence
between slices. A short command therefore returns its terminal result from the
original tool call, while an explicitly short yield or a command still running
after the requested window returns the retained session id. Empty internal
polls use the exact process-control route and never create another model turn or
workspace mutation admission. The requested window is honored up to 4 minutes
(10 seconds when omitted)
so a build or test run the model asked to wait for returns its terminal result
in one tool call instead of repeated empty `write_stdin` polls. The ceiling stays
under the 5-minute Claude prompt-cache TTL. So a dev server, watcher, tail or
REPL does not hold the turn for minutes, the call still returns once output it
produced has been quiet for 5 seconds after the ordinary 30-second window, or
after 2 seconds when that output ends in an input prompt
(`looksLikeInputPrompt`). A call that produced no output waits for exit or its
requested window. An `exec_command` without a TTY
that the model did not mark `background: true` waits at least 60 seconds
(`COMMAND_FINISH_FLOOR_MS`) however short a wait it asked for, still returning
the moment the command exits; when the requested wait is that short, its
quiet-output return applies only after those 60 seconds, while the input-prompt
return still applies at once. A requested wait above the ordinary 30-second window
keeps the ordinary quiet-output return. Models often ask for a yield of
a second or less and then poll the handle with `command_read`, although most
such commands finish within a minute. Servers, watchers and deliberate parallel
runs pass `background: true` (or use a TTY) to keep the requested short wait;
the turn-cancellation layer removes the flag before the SDK and providers see
the arguments. The floor applies wherever the turn-cancellation layer is
installed. Connected Machine (op-stream) commands
are sent the effective wait as their requested yield (for a non-TTY foreground
call, the larger of the requested wait and the 60-second floor; otherwise the
requested wait) and cap it at 60 seconds
(`SELFHOSTED_BACKGROUND_MAX_YIELD_MS`, equal to the floor), so a command that
ends within a minute returns in the same call there too. The machine waits that
window in one block; when a Steer is waiting, the turn ends the block early
through the operation's `yieldExecCommand` control (an abort signal on the
op-stream yield), so the command returns its background handle promptly and
keeps running, exactly as when the window ends. The early yield waits out
`OP_STREAM_EARLY_YIELD_GRACE_MS` (1 second) from when the operation is running,
so a quick command started while a Steer waits still returns its result
inline. Lifecycle commands and commands without background adoption keep their
wait; Pause and turn cancellation still cancel the operation at once. Connected
Machine commands receive an empty, closed stdin, so an input prompt reads
end-of-file instead of waiting out the window.
Live output still streams to the command card while the call
waits, and Pause/Steer cancellation is still checked between slices. The
model-facing `exec_command` schema is non-strict and requires only `cmd` and
`max_output_tokens`. An
omitted `login`, `tty` or `yield_time_ms` is filled with `false`, `false` and
`10000` before every inner layer, so execution matches the values models chose
under the strict schema; `shell` and `workdir` keep their absent meaning.

The function `apply_patch` tool offers an optional `then` shell command
(settings.experimentApplyPatchThen, on by default;
`OPENGENI_EXPERIMENT_APPLY_PATCH_THEN=false` restores the plain tool, its
description and prompt, and SDK patch application). It runs once,
only when every patch operation applied, through the same capability set's
outermost `exec_command` tool (lean defaults, turn cancellation, finish floor,
secret references and leak guard, routing, provider truncation and approval
policy), under its own call id `<callId>:then`, and its result follows the patch
result in the same tool output. It runs inside the exclusive `apply_patch` call,
so the batch ordering is unchanged. A thrown shell failure is rendered into the
result rather than propagated, so the edit call is never settled as not started
and replayed; turn cancellation still propagates. The hosted `apply_patch` tool
type has no `then`. One system-prompt sentence next to the apply_patch rule
suggests it. The same setting applies the patch one file section at a time: an
empty Add File section creates an empty file, an Invalid Context failure shows
the closest matching region of the file with line numbers, out-of-order hunks
are retried in file order, and each section reports its own result. See
`packages/runtime/src/apply-patch-then.ts` and
`packages/runtime/src/apply-patch-robust.ts`.

Internal synchronous filesystem commands use `sandbox/synchronous-command.ts`
to collect complete output from the same invocation until provider terminal/EOF
proof. Routing retains and atomically captures the raw initial receipt before
observation; read-only setup handles stay on their resolved backend for the
whole wait. Composite imports keep an enclosing admission and backend pin;
admitted Modal shell subcommands receive fresh exact retained admissions rather
than reusing the enclosing command alias. Worker Skill operations use the turn
cancellation controller's non-PTY, lossless runner, with no background adoption.
Markers never substitute for original exit proof. An unobservable command
remains pending/unknown and is not replayed through another write path.
Existing interrupted-command recovery and physical settlement gates still apply.

Complete output is a separate requirement from physical exit. Trusted adapter
pages bind separate stdout/stderr bytes to the original identity and contiguous
cursors; a truncated or merged presentation banner is not a collection receipt.
The SDK-native collection scope starts before dispatch and tees the original
process streams without replacing its child, handle, or ordinary shell behavior.
Shared terminal reads and custody retries preserve the trusted page until
capture and settlement succeed. An immediate Modal exit without retained-process
persistence keeps its trusted page inside the synchronous collection scope,
including nested routing snapshots. That session-bound transient receipt is
cleared on return or rejection; running and durably retained pages keep their
existing capture/acknowledgment lifetime. No completed-command timer or global
output cache is introduced. A status query may prove physical quiescence
after stream loss, but must not turn incomplete output into filesystem success.

Daytona filesystem collection uses a runtime-owned binding to the registered
client's exact authenticated sandbox and one framed native command session.
`daytona-command-frames.ts` validates nonce/source-bound separate-stream frames,
both EOFs and matching original exit; `daytona-framed-command.ts` recovers only
that session and command. Existing marker/PGID control owns physical cancellation.
After durable output capture and settlement, routing awaits native namespace
cleanup before releasing the route. Cleanup failure remains retryable; deletion
or a missing session never substitutes for exit/EOF proof. Ordinary shell and PTY
execution stay outside this collection scope.

An attempted command transport that loses its first execution ID remains
outcome-unknown, including response-header loss and ambiguous HTTP failures.
It cannot manufacture exit 1, replay Start or invent a control target; physical
cleanup remains joined when exact recovery authority is unavailable. Local
non-dispatch proof is restricted to the unchanged default SDK command binding
failing before its command transport is invoked. A custom factory's absent
fetch, remote error classification or missing init is not that proof.

Remote cancellation joins survive observation loss and transfer-start. Only
exact terminal proof or committed durable adoption releases the join; failed
adoption restores cleanup through the original launch client. Locally proven
pre-dispatch refusal retires a provisional join without inventing a remote
process. Offline RPC errors are not that proof. The synchronous runner checks
won cancellation before returning a terminal result, including exit-zero races.

If that process's durable row already records exit or loss, a later model-visible
`write_stdin` remains fenced before provider dispatch but returns the stored
terminal exit/loss banner. It never labels a permanently dead handle as a
retryable platform fault or calls the provider again. If provider polling and a
lease-loss reconciler race to settle the same terminal state, the first durable
state and evidence reason win; a later matching state/exit proof is idempotent
and unpins the local route even when its bounded evidence reason differs, while
a contradictory state or exit code remains outcome-unknown and pinned.

The direct receipt remains the preferred path. If its three Postgres attempts
exhaust, `runAgentTurn` does not suppress the failure or infer a receipt from
Temporal terminal state. It instead retries delivery of one immutable physical
proof through `signalWithStart`, using a 250 ms-to-5 s bounded delivery backoff.
The proof binds the exact account, workspace, session, attempt, workflow id,
workflow run id, and activity id; retrying changes none of those fields and
retries only Temporal delivery, never DB eligibility or workflow state. A
missing signaler or an activity exit without either a committed receipt or an
accepted proof fails hard.

The workflow deduplicates an accepted proof and, before every ordinary peek,
close, or `continueAsNew` boundary, passes it to a DB-only control activity.
That activity has bounded executions with unbounded Temporal retry and calls
the same idempotent receipt transaction. Under the canonical control →
workspace → session → turn → attempt locks, the transaction additionally
matches the proof's exact account/workflow-run/activity dispatch before it may
set `quiesced_at`, append the queue event, advance session sequence/version, and
enqueue the exact wake revision. The signal is durable recovery evidence, not
admission authority. NATS publish happens only after the transaction and is
best-effort live fanout; a NATS failure cannot trigger proof recovery or undo a
committed receipt.

Settling or stale-rejecting an interruption atomically commits its own durable
control wake. Activity-owned recoverable shutdown commits an ordinary durable
wake in the same transaction as `turn.recovery.requested`. While the receipt is
absent, wake acknowledgement remains pending for either recovery form,
`peekSessionWork` returns `cancellation-wait`, and every claim path remains
`control-pending` from the interruption ledger alone—queue presentation metadata
is never admission authority. The workflow waits up to five seconds for a wake
and may then close without running another turn activity; the outbox continues
bounded redelivery until the exact activity disappears or supplies its proof.
When an attempt-owned retained process was the final writer, its terminal
settlement advances that outbox revision atomically, so settlement racing the
workflow's last reconciliation check cannot be lost. A proof accepted at that
timeout boundary is persisted before close. Once the
receipt commits, its coalescing outbox wake uses immediate `signalWithStart` on
the same stable workflow id, which restarts the exact
session and admits the replacement once. This event-driven path needs no
quiescence scanner, inferred timeout, polling loop, synthetic user message,
prompt/history/effect replay, or duplicate visible queue row. Admission searches
all closed attempts for a settled or stale-rejected interruption that still
lacks its receipt; a newer recovery generation cannot hide the exact predecessor
that a queued Steer is waiting for. Reconciliation still requires the bound
Temporal activity to be absent, heartbeat-expired, or attached to an exact
workflow run that Temporal reports as missing, plus no open workspace writers
or retained processes—elapsed time alone is never proof. Queue telemetry follows
the latest live interruption and any exact predecessor referenced by a queued
human/API Steer, so `stoppingPreviousAttempt` remains truthful without allowing
unrelated historical attempts to contaminate current UI.
The same DB-only reconciliation lane also repairs a paused pre-fix row whose
receipt is already durable but whose session status still says `recovering`;
that case skips Temporal liveness inspection and idempotently parks only the
session projection.

## Pausing again

An already-paused session can receive Pause with a new idempotency key to re-arm
its own settled interruption's missing quiescence wake. This preserves control
revision and paused admission; the existing worker still proves exact activity
settlement and writer quiescence. Replaying the same key adds no wake revision.
