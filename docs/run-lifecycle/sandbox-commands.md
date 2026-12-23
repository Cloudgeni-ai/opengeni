# Sandbox commands: start, observation and containment

Retained commands on Modal, Connected Machines and other backends, and closing idle ones. Part of the [run lifecycle](../run-lifecycle.md).

## Command start and unknown outcomes

Owned-box platform setup that fails only because the sandbox's machine agent
did not answer (offline, reconnecting, draining, timed out or replaced, as a
typed `SelfhostedControlError`) also recovers the same turn, as
`sandbox_command_start_unavailable` with the connectivity backoff and the
five-recovery budget; exhaustion fails the turn as before, without the Modal
parking ([recovery](recovery.md)). Setup runs before any model-requested command reaches
the box, and its credential, client, repository and file hooks are
idempotent. The one non-idempotent step, a rig setup script that started and
did not finish, keeps its failure terminal, and an uncertain mutation outcome
anywhere in the failure still vetoes recovery. The same liveness error from a
model's own command is never classified this way.

An observation deadline, NOT_FOUND or provider/lease loss is not completion
proof. Once the exact closed, quiesced attempt's home setup invocation has a
real exit code, all its retained invocations have exited and every admitted
operation is settled, control reconciliation removes only the uncertainty
marker and durably wakes the original turn. Preparation reruns its idempotent
setup rather than resuming an unwound SDK frame or replaying an unknown command.
The accepted trigger, history, generation and recovery budget stay unchanged;
effective Pause and exhausted-recovery markers still win. Pure DB peek remains
read-only. Legacy
`ContainerExec` still disables SDK retries and cannot recover an execution id
lost with its response. Required first-party
connect/tools-list also treats a rolling API
replacement's temporary `404` or statusless plain transport `Error` as
recovery-safe. That narrow exception does not apply to external MCP servers,
tool invocation, explicit non-404 client responses, or typed
protocol/programming failures. The retry classifier records typed out-of-band
category metadata without rewriting the exact source diagnostic retained by
Opengeni. A failed MCP request records its HTTP method, parsed JSON-RPC method
when available, and a bounded exact source/cause chain in the durable recovery
detail before SDK layers can flatten the transport error. Only genuinely public
SDK/console diagnostics receive a fixed structural projection; raw transport
messages, URLs, and response bodies remain exact on internal data paths. Outside
rendered tool failures, other HTTP client failures and unknown provider codes
remain authoritative and terminal. Hitting an explicitly configured
model-call cap and budget/credit exhaustion ends the current turn gracefully;
an active goal may create a later continuation, while an otherwise idle session
waits for the next user message. For an MCP timeout that escapes after a
successful tool output, conversation truth is checkpointed before the turn
settles and the continuation is a new follow-up — the completed tool call/full
turn is never blindly replayed. Budget/credit exhaustion likewise idles the turn
rather than failing the session, so a top-up lets the same session continue.

**Modal Start DNS provenance and unknown outcomes.** The pinned
`@grpc/grpc-js@1.14.4` resolver (`resolver-dns.ts`, `defaultResolutionError`)
creates `UNAVAILABLE: Name resolution failed for target dns:...` locally.
An initial configuration failure exits `ResolvingCall` before constructing a
retrying child or reaching `LoadBalancingCall`'s transport dispatch, so that
specific local path sends no Start bytes. But `subchannel-call.ts` accepts
server-controlled `grpc-status`/`grpc-message` trailers, and `nice-grpc@2.1.17`
`wrapClientError` converts both origins to the same public
`ClientError(path, code, details)`. The accepting TLS-server regression in
`packages/runtime/test/modal-command-router-wire.test.ts` demonstrates a
dispatched Start returning identical DNS text. Exact status/details/hostname
matching therefore cannot prove pre-dispatch provenance.

Unpatched `modal@0.9.0` also wraps `execStart` in `callUnary` with ten transient
retries: a final genuine resolver failure can follow an earlier dispatched
attempt. `patches/modal@0.9.0.patch` bypasses that transient retry loop for Start
and disables grpc-js transparent retries on the task-router channel. The
existing authentication-rejection retry and read/control retry loops remain;
the native command wire already disables gRPC retries. Neither reusing an
`execId` nor unspecified server-side deduplication licenses Start replay.

After an ambiguous native Start, `ProviderCommandStartOutcomeUnknownError`
carries the original client-chosen invocation. Routing completes the tool-side
admission with `outcome_unknown` by promoting that exact locator through the
existing retained-process protocol, never by marking its provider rejection or
physical exit. Its database parent remains `provider_outcome='retained'` with
`settled_at IS NULL`, preserving capture, rotation and successor/quiescence
fences until exact terminal proof. A supervised launch keeps its existing
pre-dispatch reservation and does not release user code on an ambiguous reply.
Local readiness cancellation/closure carries distinct never-dispatched proof:
settle only its exact supervised reservation, never retain a phantom invocation
or authorize another launch. Closed/cancelled proof vetoes connectivity recovery
even when a nested cause is a readiness failure.
Failed promotion retains the same candidate and retries only settlement before
inspection/control. Model-facing function tools return explicit uncertainty,
the numeric inspection handle when available, and no blind-retry advice; the
physical tool fence keeps the process registered for cleanup. Setup/lifecycle
callers still throw and never receive a fabricated successful result. The
scripted Runner and native PostgreSQL worker tests cover continuation,
exactly-once Start, failed promotion recovery, retained writer fencing and
terminal-proof settlement. No new database outcome or migration is required.

Post-ACK native observation failure uses that same internal writer-retention and
no-replay parking boundary. Mixed or unreadable transport graphs produce typed
uncertainty but grant no automatic read retry; pure missing-handle or persistence
failures retain their existing behavior. Shared router lookup cancellation is
waiter-local. Supervised cancellation preserves durable intent and its original
writer; a bounded helper observation failure keeps the same helper UUID, cursor
and partial response for a later drain. Rejection never proves quiescence or
permits numeric-PID fallback or another possibly dispatched helper Start.

When a model-facing foreground wait returns an unavailable observation for a
durably adoptable command, it commits the ordinary session background-command
handoff **before** exposing its command UUID, just as it does for a running
receipt. Only then does the turn fence remove its shell registration. Failed
adoption, cancelled waits and worker-local handles keep their existing ownership
rules. Setup/lifecycle calls still throw; nothing replays a Start or claims exit.
The process holder and parent admission stay active and continue to block
non-point-in-time capture until exact provider proof or the existing idle/deadline
containment settles them. This prevents an unavailable observer from owning both
an unfindable command ID and an unfinishable turn cleanup loop.

An exact Modal router `FAILED_PRECONDITION` / `exec not found` response means
observation state is unavailable, not that a process group has stopped. It is
typed non-retryable read uncertainty, never Start replay or physical-loss proof.
The reaper records `process_observation_unavailable` rather than generic
`provider_error`; protected failure diagnostics retain the source/cause chain
and numeric gRPC statuses, while public logs contain only the lookup key and
bounded probe stage. Forgotten output cannot be reconstructed. The existing
idle-command window, explicit disable switch and provider deadline remain
unchanged; a successful containment still captures before stopping the box.

## Workspace admissions and retained commands

Every operation that may mutate a persistable `/workspace` first enters one
lease-scoped turn/direct/process admission ledger. In one transaction, admission
binds the session group, warm lease epoch, provider identity, and pinned route to
the canonical turn attempt, an API request UUID held as `direct:<request UUID>`,
or an exact retained-process UUID held as `process:<process UUID>`, then
increments `workspace_generation` and inserts the operation row. The exact
provider promise is physically settled as `resolved` or `rejected`; a resolved
result then passes the matching authority/lease/provider/route acceptance fences
before its output is accepted. Only a turn admission can use authoritative
`session_turn_attempts.quiesced_at` for its exact attempt; direct and process
authority remain capture blockers until settled. The one exception is a warm
checkpoint around a running background command
([idle sandboxes and warm checkpoints](sandbox-idle-and-checkpoints.md#deletion-capture-and-warm-checkpoints)).

A resolved exact admission whose transaction committed before output acceptance
failed raises `SandboxWorkspaceMutationOutputRejectedError` with its immutable
physical receipt. Worker and direct routing preserve this distinction as
`sandbox_mutation_output_rejected`, reject the output, and never replay provider
work. Missing or contradictory receipts and failed commits remain unknown;
savepoint release inside a caller-owned transaction cannot mint committed proof.
A partially applied batch still forbids complete-batch replay even when its
admission settles. SDK capability invocations retain the actual typed rejection
through error-rendering fallbacks in an invocation-local async fence: nested
calls retain it, later batch dispatch stops, and concurrent invocations remain
independent. A caught uncertain item or partial provider batch stays in the typed
failure graph and vetoes complete-invocation certainty; unknown-only tool results
keep their existing inspection advice. This classification grants no recovery or public Retry authority,
and does not rewrite existing events or conversation history.

A yielded managed process first promotes its parent admission to retained state
and creates the non-TTL process holder before the internal provider locator can
leave the routing layer. The holder preserves exact cleanup authority while the
same shell tool continues its foreground wait. A command that proves terminal
during that wait returns inline and never becomes session background state.
Only providers whose process locator is controllable from another worker may
end that wait with a second, exact-attempt-fenced adoption transaction that
inserts its session-owned command row immediately before the model receives the
live locator. On Docker and Unix-local boxes every command runs under a small
POSIX `sh` supervisor inside the box
(`packages/runtime/src/sandbox/durable-shell-process.ts`): stdin is a FIFO,
output goes to a file with a committed read offset, and the exit status is
written next to them, under `${TMPDIR:-/tmp}/opengeni-exec-<uid>/<namespace>/<id>`.
Its handles are random numbers of at least 1,000,000, and any later session
object for the same container or workspace (another turn, another worker, the
reaper) reads, writes and stops the command with one short shell invocation, so
these handles are adopted like Modal's. Interactive shells (`bash`, `sh -i`) are
adopted too: a person who steers or whose turn ends expects what the agent
started to keep running, and idle command containment (below) still drains a
box nobody uses. A later turn reaches an adopted command by the handle the model
was given: `write_stdin` and `command_input` first look up the session's running
background command with that handle on the exact home lease epoch and provider
instance (`findRunningSessionBackgroundProcess`) and bind it to the routing
session; it stays session-owned and that turn neither adopts nor finalizes it.
Only handles nothing outside one worker can reach stay turn-scoped: the SDK's
own small in-memory Local and Docker handles (a `runAs` user, a terminal without
util-linux `script`, or a box without `mkfifo` and fractional `sleep`). After the bounded foreground wait those return an
explicitly turn-scoped handle, stay registered with the exact turn cancellation
fence, and are stopped and settled by ordinary completion, Pause, Steer and
cancellation before workspace capture. A supervised Docker or local command is
retained with `reconciler_version = 2` (migration 0840): a worker built before
the supervisor would look for it in its own memory and settle a live command as
lost, so the original three-argument
`claim_terminal_retained_processes(uuid,integer,bigint)`, which such a worker
calls, now returns only version 1 rows, and current workers call the
four-argument claim with `RETAINED_PROCESS_RECONCILER_VERSION`. During a rolling
deploy an older reaper therefore leaves these commands to a newer one. Bump the
version, never reuse it, when a later process kind needs a newer reaper.
Never wait for an indefinitely running
server to exit before returning control to its owning agent. A yielded
Connected Machine exec likewise creates its session-owned background-command
row before returning; that row freezes the physical control workspace,
enrollment, connection instance, and op ID. The exact parent admission,
process UUID, and provider locator or Connected Machine locator remain pinned
across active-pointer movement.
New background-command registrations retain the original command text separately
from their 512-character preview. Clipped previews end in an ellipsis; the UI
uses the complete text for hover and expansion. Existing rows without full text
fall back to their saved preview. Managed exec recovery preserves the original
command before any later read adopts the retained process.

If observation fails before a legacy Modal router command receives that row,
`recoverManagedSessionBackgroundCommand` transfers its lifetime after the exact
owning attempt closes. The reaper holds its current claim and copied physical
identity, then takes the canonical session/control prefix and locks the process
before adoption. Live attempts, supervised commands and Connected Machines do
not use this compatibility lane. Recovery preserves provider state, output
cursors, parent admission and process holder, with an explicit unknown-outcome
preview and no replay or invented exit. The same transaction enqueues a workflow
wake, so unrelated later turns can proceed. Paused/cancelled control or an existing
process cancellation request creates a stopping command; recovery never resumes
paused work or revives a cancelled command.

Both provider paths serialize session adoption with Steer, Pause, terminal
Cancel, and session-tree deletion through the canonical workspace-control,
workspace, session, turn, and exact-attempt fence. Managed retention and session
adoption are deliberately separate so a provider's short yield is not mistaken
for a model-visible background command. For Connected Machines, the op-stream
yield path takes exact failure-cancellation authority before the adoption
transaction begins; if the fence rejects, that path exact-cancels the frozen op,
while a committed row transfers cancellation to session control and
reconciliation. This closes the post-commit/pre-unwind window in which attempt
cancellation could otherwise send `OpCancel` after durable adoption.
Model/user stdin is a separate process-owned mutation admission. Resize, EOF,
cancellation, helper exec, and drain polling are process control: they may prove
exit/loss but do not advance `workspace_generation`. Exact exit/loss atomically
settles the parent and process holder and closes any matching PTY; duplicate
identical proof is idempotent, while missing/conflicting proof keeps the fence
closed. Normal turn finalization drains only attempt-owned yielded shells before
workspace capture. Once a command's durable session adoption commits, normal
completion and Steer detach from it instead of cancelling it. Session/workspace
Pause and terminal Cancel atomically transition adopted commands to `stopping`;
provider-specific reconciliation then stops them (through the native supervisor,
or, for an unsupervised command, by running the token/PGID-guarded TERM/KILL
helper against the turn shell marker persisted at adoption) and proves exact
exit/loss before settlement.
Resume never revives a stopping command. Connected Machines and other
non-persistable routes do not dirty the provisioned cloud-home generation.

If an owner finalizer or worker dies before reaching that settlement, the sole
global lease reaper also runs a bounded, oldest-due reconciliation batch. A
direct owner or closed exact turn attempt makes a process eligible for provider
inspection only: owner/turn state, row age, timeout, and expired claim are never
physical-exit proof. The worker resumes the exact persisted provider envelope
and accepts only an exact SDK exit banner, exact provider-session-lost banner,
or structured provider-instance `NOT_FOUND`. It durably checkpoints that proof
before calling the same canonical settlement transaction, so a worker crash in
between can reclaim coordination without probing again. Running, malformed,
unsupported, identity-mismatched, timed-out, and transient provider results are
deferred without changing the process, admission, PTY, holder, lease, archive,
snapshot, or workspace generation. Settlement copies and fences the process
UUID, parent admission, process holder, lease/group, provider backend/instance,
lease epoch, route target/epoch, and provider session; exact replays are
idempotent and cannot touch a successor. This reconciliation never calls a
provider terminate/kill API and never captures or rotates a workspace snapshot.
When a probe of a command on the lease's exact current warm box resumes that box
and the provider answers NotFound, the box itself is gone, not just the command.
The reconciler then retires the whole box in one transaction through
the same `markWarmLeaseInstanceLost` path routing uses: every active command,
open request, PTY and process holder of that exact epoch and instance is settled,
the lease goes cold with loss evidence, lifecycle waiters (including a turn
parked behind the rotation) are woken, and the other commands of that box in the
same batch are not probed again (any of them a closed turn never adopted first
gets its session background record, so the agent hears about it). Before, each command needed its own probe, at
most 20 per sweep, so 35 commands took 11 extra minutes. A lease already
draining is left to its drain, whose capture finds the box missing and settles
the same set. Their agent notices say the command "is no longer running because its
sandbox was shut down or lost; whether it finished is unknown" and to check its
effects before running it again, instead of the generic "result unavailable".
The session's Incoming panel shows several such results as one row.
Repeated Modal binding-missing or binding-mismatch observations enter a durable
24-hour reconciliation quarantine after five claimed probes. Quarantine is
only backoff: the process remains active, retains every blocker, carries no
exit/loss proof, and is periodically eligible for a later positive binding
lookup and ordinary reconciliation.
A Modal command's exit is reported only once both output streams reach EOF.
Output is therefore read in 1 MiB pages per stream over a widened HTTP/2 flow
window. Within one claim, observation or cancellation, the reaper keeps
reading while a backlog remains: the provider reports the process exited but
its output is not yet at EOF, or a live process just produced a large page
(256 KiB or more). Reads are bounded by eight reads and ten seconds per claim
and sixty seconds per sweep. A command left with a backlog is re-probed at
reaper cadence; one that only trickles output, such as a server, stays on the
exponential backoff reserved for quiet commands and failures. Supervised
commands keep their own proof path. Without this, a command that finished in
seconds but printed megabytes stayed running for hours, holding its process
blocker and preventing idle drain and capture until the provider deadline.
The durable record keeps at most 16 MiB per stream plus the stream's final
page, with explicit markers where output was skipped; later bytes are still
read, and live output returned to the agent is not capped.
A turn reads a foreground command in short slices (250 ms), but the router can
deliver the last bytes and EOF later than that, for example on a busy box
shared by several sessions. Once the exit poll reports an exit, a read keeps
reading the remaining output for up to four seconds past its slice, within one
page, so the command returns at its exit with its output instead of reporting
"running" until the reaper's slower reads settle it. A command whose pipe stays
open after exit (a background child still writing to it) pays this wait at
most once every 15 seconds; reads in between return at their slice. When a
read needs this tail, the worker logs a warning (at most once a minute per
sandbox session) with how long the tail took, so a slow router shows up in
operator logs instead of only as slow commands.
The app exports bounded owner-state/backlog, reconciliation, and expired-drain
metrics; dashboard/PromQL integration is coordinated separately.

Turn cleanup also checks the exact durable process UUID and copied backend route.
If reconciliation already committed physical terminal proof, cleanup forgets its
stale local route even when a pending output capture or old provider transport
cannot advance. Missing rows, active rows, mismatched routes and failed reads
never prove quiescence. This check is cleanup-only and does not accept rejected
output into model history or replay the original command.

Command reads expose `observationStatus: unavailable` when the exact retained
process cannot be observed; session aggregates expose `unavailableCount`.
The panel and sidebar distinguish that uncertainty from running or a requested
stop. Observation failure never invents terminal state, and definitive settlement
clears the unavailable projection.

Connected Machine background commands use the same proof-before-settlement
discipline without borrowing managed lease identity. The global maintenance pass
claims oldest-due rows with `SKIP LOCKED`, sends `OpQuery` for `running` or
idempotent `OpCancel` for `stopping` to the immutable launch subject with epoch
zero, and checkpoints the typed terminal provider observation before changing
the lifecycle row. Running, offline, timed-out, malformed, and successor-only
states remain active/deferred; connection retirement or elapsed time is not
physical proof and cannot license replay or rebinding.
The exact terminal transition is also the fallback agent-input boundary: changing the
command to `exited|lost` and appending `session.command.finished` commit
together. For a nonterminal session, one dedupe-keyed
`background_command_result` and `system.update.pending` join that transaction
unless command completion was already observed. The result carries the start
and end of the retained output as text (`output`: at most 8 KiB of output read
from at most 16 rows, with the command_read marker naming any omitted middle
and its cursor; the omitted-row count stops at 1,000 rows), so the turn it
wakes or reaches needs no extra read; a failed or oversized read leaves
`output` absent and never blocks the settlement. A `lost` result (sandbox gone
or contained, often settled in bulk) carries no `output`; its output stays
readable. A
command completion registers
a workflow wake only for a current explicit session input wait. Otherwise the
result stays available without starting a model turn, including failures and
results queued before the preceding turn finished. Eligible new input can carry
compatible pending command results. Claim selects non-command input before
command notices and before the batch read limit, so command backlogs cannot
block later messages. Incompatible command notices remain pending. Human pause,
execution-authority boundaries and the batch size/byte limits still apply.
A successful agent-facing command read that reports `exited|lost` records
completion observation and suppresses a still-pending completion notification.
A running read does not observe future completion. Observation concerns terminal
status, not whether every output byte was read. Reads of arbitrary audit events
or redirected files do not acknowledge commands. Already-claimed notifications
may still arrive once; delivered history and earlier running tool receipts remain
unchanged. Observation happens while serving the read, without a separate
worker-history delivery handshake; a crash between observation and receipt
preservation is an accepted tradeoff.
A running turn also delivers results itself. After each function tool or hosted `apply_patch` edit the
worker takes the session's still-pending command results, oldest first, each
that fits the room the tool's own output leaves in the model's tool-output
budget (at most 16 KiB; nothing below 1 KiB, so a large tool output never has
its end pushed into the truncated middle), observing each command and superseding its pending result in one
transaction exactly as a terminal read does, and appends them (summary,
command ID, output) to that plain-text tool result, which the model reads with
its next call. The appended text is masked for known secret values first
(hosted `apply_patch` results bypass the function-tool masking). A cheap
unlocked probe skips the session lock when nothing is
pending. JSON, image and structured results are left unchanged, nothing is
taken once the turn is cancelled, and nothing is taken in a model step after a
`wait_for_input` started (that wait could otherwise end the turn with a result
the model has not read and that no longer wakes it). A `wait_for_input` in a
step whose other results already carried command results is refused with a
short explanation (its reply was not shown, so the model sends it again), and
the turn continues. The appended text is part of the
stored tool result, so history and the prompt-cache prefix never change; the
timeline shows the tool's own output. The prompt's do-not-poll sentence
renders only when this delivery is on. Results not taken during the turn stay
pending and arrive as ordinary input, as above. A crash between taking and
storing the tool result loses only that copy, as with a terminal read; the
output stays readable.
Subsequent retained reads reuse the persisted completion-observation receipt
without reacquiring session/event write locks. They still perform the same scoped
command and output reads; the first observation retains settlement/claim locking.
A failed or cancelled session remains terminal and
keeps event-only command audit rather than reopening pending model input. A
failed transaction leaves the command unsettled so the same already-checkpointed
proof can retry; a duplicate proof cannot create a second result.
For a managed retained process, its process row, parent admission, process
holder, lease counts, linked command transition, event, model input, and wake
are one transaction. A notification failure therefore rolls the process back
to active with its provider proof intact; the reaper defers that exact proof and
never repeats provider execution.
`command_read` returns command-specific bounded retained output and current
status with a continuation cursor; reads work while running and after settlement,
subject to explicit retention limits. While the command runs, `command_read`
waits for it to finish (default 30 seconds; `waitSeconds: 0` reads at once) and
`command_wait` uses the same read path with a 45-second default. `command_wait`
also accepts `commandIds` (up to eight) with `waitFor: "all"` (default) or
`"any"`, and an optional cursor per command; the output budget is split across
them. A wait ends when the commands settle, at its deadline, on a pending Steer
for the caller's turn, or on abort, never on new output alone; finish events are
live hints rather than command-state authority, and waits recheck durable
command state (reauthorizing) once a second if a hint is missed. The output is
read once at the end. For a command of the turn's own sandbox, the worker first
reads it (which authorizes), refreshes it from the sandbox, then holds one API
request for the whole wait and refreshes the command once a second beside it
(`packages/runtime/src/command-read-refresh.ts`). A refresh that fails closed
ends the held request with that failure. An API process that starts shutting
down ends its held waits with the current read, and the worker holds the rest of
the wait on another one. A read without a cursor that exceeds the byte budget
returns its start (half the budget) as `chunks`, its end as `tail`, and the
approximate size and cursor of the omitted middle as `omitted`; head and tail
together stay within one 64-row page, so very many small frames show at most
64 of them. The size counts the exact parts of the boundary rows plus the
other rows in between at the average size of the rows the read fetched, from
the event index alone. `nextCursor` then points at that middle, and a read with
an explicit cursor pages on from it without repeating the tail, so callers that
page still receive every byte; `endCursor` follows the newest output for later
reads of new output only. A malformed cursor fails before any wait. The model
receives these reads as plain text (state, exit code, output with an
omitted-middle marker, and the cursor for newer output, with a hint to pass
`waitSeconds: 0` when paging a running command); Codemode and other
programmatic callers keep the structured receipt. Sending
stdin is a separate capability, explicitly unsupported when the provider has no
interactive transport. A longer wait uses session-level `wait_for_input`,
whose timeout never cancels the command.

Session-authorized background-command GETs project stored Connected Machine
`reconciliation` diagnostics: the last bounded outcome, attempt count, due/claim
timestamps, and checkpointed terminal proof. Offline/error observations also
project `observationStatus: unavailable`. These reads neither call the provider
nor acknowledge output or model notifications. A proof can precede durable
command settlement; `lost` may mean tracking ended, not physical process exit.
The diagnostics expose no native final-ACK receipt or original routing locator.

## Modal retained-command observation

A resumed Modal SDK session restores the sandbox but not adapter-local numeric
process handles. New commands use `modal-command-control.ts` and the verified
Modal 0.9.0 task-command-router RPC contract: the admitted workspace generation is
their route-scoped numeric alias, while opaque provider execution identity and
per-stream output cursors live in `sandbox_retained_processes.provider_command`.
Promotion commits the locator with process retention. API, worker, and reaper
readers adopt only the original sandbox identity. `modal-router-v1` stores a
client-generated execution UUID and independent stdout/stderr byte offsets.
Output and offsets commit in one expected-cursor transaction; an overlapping
reader discards its stale page and rereads before exposing a terminal receipt.
Bounded reads may stop inside a provider chunk and resume at the exact byte
offset. Split UTF-8 suffixes survive that boundary. Stdin reserves byte offsets
before dispatch; ambiguous sends never replay silently. Both streams must reach
EOF and authenticated provider polling must prove exit before settlement.
Sandbox files and printed status text are never
execution authority. Failed initial observation still retains a successful
start's locator; an ambiguous start is never automatically replayed.
Router access credentials remain in memory, use authenticated TLS, and are
renewed between operations. The narrow gRPC wire boundary preserves aborts and
does not retry mutations. Control-plane access uses a version-guarded
non-retrying middleware factory: Modal 0.9.0 otherwise drops abort signals for
streaming and retry-disabled calls. Cancelling observation is not process-exit proof;
the existing token/PGID cleanup fence still owns physical cancellation.

After a successful Start, native output/poll transport failures retry only the
same execution UUID and committed byte offsets. One read is bounded by its
original requested wait and at most five read attempts; it never repeats Start
or nonempty stdin. Foreground shell observation continues only within the
original model-facing wait. Exhaustion returns explicit observation-unavailable
uncertainty, with the exact retained locator and already captured output, rather
than a fake exit, early background adoption, or a raw transport exception that
fails the turn. Attempt cancellation aborts in-flight foreground reads while
the independent physical settlement fence remains closed.
Fixed supervision helpers use the same observation path within their existing
five-second budgets. Materialization probes preserve their diagnostics and
original locator. If an internal lifecycle observer unwinds with typed
observation uncertainty, exact-attempt settlement parks setup with the existing
durable no-replay marker, without replenishing the five-replacement recovery
budget. Database capture, cursor/identity mismatch, missing handles and
non-transport provider failures do not acquire read-retry or replay authority.
Numeric and string gRPC transport codes and bounded AggregateError causes
dominate terminal sandbox hints; transient observation can never retire a live
lease or authorize command replay.

Modal commands use only the `modal-router-v1` locator. The earlier
batch-index `modal-control-v1` reader has been removed; any historical exited
row that still carries that locator is immutable evidence and never authorizes
reading or execution.

Modal lease readiness uses `ModalCommandControl.verifyExecReadiness`: a fixed
`/bin/true` invocation with no shell, user environment or command admission.
The existing 60-second budget covers channel readiness and exit observation.
Only typed local pre-dispatch failure retries Start. A transport failure after
dispatch instead observes the same UUID, retrying transient reads without another
Start. Budget expiry and attempt cancellation abort the native RPCs; success
requires zero exit and EOF on both streams. Definitive rejection and nonzero
exit remain failures. This applies to both new boxes and warm reattachment.

Fixed supervision-capability and materialization-visibility probes likewise
observe their original task/exec identity after a typed lost Start acknowledgement.
They keep their existing five-second and thirty-second budgets. Visibility
observation can continue across multiple unavailable read windows while preserving
its private partial output and exact cursors; contradictory identities and mixed
no-retry failures remain authoritative. Probe continuation never repeats Start
or the surrounding workspace mutation.

For native retained stdin, a transport acknowledgement failure after reserving
the byte range carries typed input-outcome uncertainty. The reserved range remains
consumed and the input is never resent. The worker's retained-process tool returns
explicit no-resend guidance and permits empty-input observation of the original
command. Settling the rejected child RPC promise is not proof that input bytes
were rejected; the retained parent command and holder keep their existing lifetime
and exact terminal-proof fence. See the
[October 2 recovery audit](../design/modal-recovery-assurance-2026-10-02.md) for
the remaining durable automatic-continuity requirements.

Other SDK-internal setup commands still use their original live SDK observer
and may yield. Their adapter-local aliases are above the admitted command range
(1–2147483647), so a setup process cannot collide with a retained command. Only
the same adapter can read those aliases; they cannot be bound as durable commands
or adopted by another reader. A missing retained alias never falls back to an
SDK process with a coincident numeric ID. Observation failure remains an error,
not command replay or exit proof.

For historical commands without that locator, the reaper reports
`process_observation_unavailable`, retaining the exact process/admission/holder.
After five probes it records `quarantined_process_observation_unavailable` and
rechecks after 24 hours through the existing reconciliation diagnostics/metrics.
A current owner's exact exit proof still settles immediately; independently
verified loss of the bound provider instance remains authoritative. Neither a
missing SDK map entry nor failure to recover terminal output proves command loss,
including when a completed entry aged out in its original adapter.

Observation backoff does not suppress provider-lifecycle checks during rotation.

**Closed-attempt command recovery.** A missing quiescence receipt can leave
queued successor work behind legacy retained commands whose provider output is
unobservable. Once the control activity verifies settlement of the exact
Temporal dispatch, reconciliation may enroll a `quiescence_containment` drain.
Enrollment requires no nonclosed attempt in the group, only unsupervised
processes of that exact attempt, no independently adopted background command,
and no other holder or open admission. It bypasses neither a live owner nor an
unresolved interruption. The existing drain saves the workspace and terminates
the exact provider before settling those commands lost and atomically queuing
an owner workflow wake. Admission and the quiescence receipt stay fenced until
physical settlement and exact reconciliation; missing output or an elapsed
observation window is never substituted for termination proof.

## Idle containment, provenance and output

**Idle command containment.** An unsupervised retained command (a legacy Modal
command, or any Docker or local background command) keeps its box warm through
a non-expiring process holder, so the zero-holder idle drain never runs for it.
A Modal box would stay up until the provider deadline kills it uncaptured;
Docker and local boxes have no deadline at all, so a shell left open would keep
them warm for ever. One rule contains such commands: running, stopping, unobservable,
or repeatedly failing observation all qualify, as long as the command printed no
output inside the window. The reaper reads a new inventory,
`list_command_containment_candidates(limit, idle window)` from migrations
0547/0599/0687/0839,
which lists enrolled drains, rotating leases, and warm or draining Modal, Docker
and local leases
whose only holders are process holders of active non-supervised processes, with
no capture or reaper hold and no open turn, turn finish, attempt close,
holder-set change or admission in the group within the window. Exact
enrollment then re-checks, with an unlocked screen first and then under the
workspace control fence and the process -> admission -> lease row locks:

- every active process is on the lease's current epoch, provider and home route,
  and none is supervised;
- no holder other than those process holders, and no unsettled admission other
  than their parent admissions;
- in every session of the sandbox group and every session owning a process on
  the lease: no open turn (`queued`, `running`, `waiting_capacity`), no
  unpaused recovering turn, no non-closed attempt, no pending quiescence
  (unsettled interruption or undrained attempt writer). Unclaimed machine input
  that will start a turn (pending immediate system updates other than command
  results; child lifecycle notices only with an active goal) is an idle-clock
  fact: the window runs from the input's creation, so input a paused session can
  never deliver cannot pin the box until the provider deadline;
- a wait is not use (migration 0687). A held `wait_for_input` and a turn parked
  in `requires_action` (a pending approval or human-input request) wait for a
  person, a child or a timer, none of which needs the machine. The wait's start
  is already on the clock as its turn finish or attempt close, so after the
  ordinary window the box is saved and stopped, the wait and the pending request
  survive, and the box resumes on demand when the answer, the timeout or other
  input starts the next turn. The containment notice itself never wakes the
  session, not even under a held wait, and never starts a turn alone when the
  input that opened a claim is rejected: it stays pending and is delivered with
  the next turn whose causal authority it can share, normally the wait's
  timeout or the person's answer (`passiveCommandNoticeSql`,
  `isPassiveCommandNotice`). Pending reads sort it after real command results,
  so it never leads a batch the planner would close on it alone. Waking would end the wait for the
  person, spend a model turn, and invite the agent to restart the stopped server
  every window. A pending approval resolved after containment resumes on a
  restored box without the command, and the notice tells the agent why;
- no active command on the lease printed output inside the window. The
  retained-process reconciler drains a running command's output into durable
  `sandbox.command.output.delta` events (keyed by the process id) at most five
  minutes apart while observation is healthy, so a command that is visibly
  working keeps its box whether or not anything waits on it, and one that
  printed nothing for the whole window is idle. Only each command's newest output
  row is read. A command whose observation is quarantined, or a window shorter
  than the reconciler's backoff, can look silent while it still runs. A busy
  command whose output goes only to a file looks idle and is contained; the
  agent receives the notice and can restart it. Only exact
  enrollment reads `session_events` (under the caller's tenant RLS); the
  inventory stays wider so that this hot table needs no owner read policy, and a
  busy lease is stamped and rotated behind the other candidates;
- a recovering turn under an effective session, ancestor or workspace pause
  does not pin the box. The inventory admits it for inspection; exact enrollment
  resolves current pause and resume overrides under the workspace control fence.
  The existing drain saves the workspace before stopping commands. The paused
  turn, history and control state survive for a later cold restore;
- the group has been unused for `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS`
  (default 30 minutes; it must exceed the idle grace and, when explicit, stay
  below the rotation lead, and it must leave the reaper period plus the drain
  capture budget before an explicit `OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS`). The
  newest attempt close, turn finish, lease holder-set change, and admission or
  settlement on the lease epoch must all be older than the window. Migration
  0547 stamps `sandbox_leases.holders_changed_at` in a trigger whenever any
  writer changes the holder counters, and gives the SECURITY DEFINER inventory
  inventory-only read policies on the turn, attempt, admission, system-update
  and goal tables so its screen sees them as the FORCE-RLS owner. Process age is
  never a fact. Set `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS=0` to explicitly
  disable new idle-command enrollments. Configuration normalizes zero to the
  existing absent window (deadline rule only), without deriving a replacement
  window or passing zero to the database inventory. Unset or blank values still
  derive the default; a derived window that cannot fit these bounds leaves idle
  containment off rather than failing boot. Disabling this rule does not undo an
  already enrolled drain, disable ordinary idle-lease reaping, or change provider
  deadlines, stop grace, capture requirements, or turn/wait/holder fences.

A holder or writer that committed first is seen and refuses enrollment; a later
one observes the requested rotation and is fenced until the successor box.
Enrollment preserves command records and holders until provider termination.
Capture excludes only enrolled parent admissions and holders; checkpoint
publication, termination, cold commit and durable wake remain owned by the
existing drain, and the box is terminated immediately after capture, so the
archive is the final state. The cold commit settles each still-active enrolled
command `lost` with the reason recorded on the lease at enrollment
(`idle_containment`, or `provider_deadline_containment` on a deadline rotation),
never an exit code; a drain enrolled by a pre-0547 worker records none and
settles as plain `provider_instance_lost`. In the same transaction it appends
`session.command.finished`, the typed `background_command_result` input and
`system.update.pending`, exactly as ordinary exit/loss proof does. The notice
names the command, says nobody used the session for N minutes and it printed
no output in that time, says the workspace was saved, and asks the agent to restart it
if still needed. A provider that disappeared before capture settles
`provider_instance_lost` without a saved-workspace claim. A real exit arriving
during the drain keeps its exit code. Failed checkpoints retain the provider and
command holders for retry. Filesystem snapshots preserve neither running
processes nor application transaction state.
`opengeni_sandbox_command_containment_total{outcome}` counts inspections and
enrolled cold commits. Pre-0547 workers keep calling the untouched legacy
`list_unobservable_command_drain_candidates(integer)` with their narrower
predicates during a rolling deploy; a later contract migration can drop it.

Supervised commands stay excluded. Native supervision is default-off, its
durable cancellation intent accepts only `provider_deadline` or `explicit_stop`,
and migration 0496 forbids legacy containment from releasing a supervised
process without its proof; an idle supervised command therefore waits for an
explicit stop or the deadline rotation.

For scheduled provider-deadline rotation, legacy commands have a separate
two-minute cancellation grace. A PTY receives one Ctrl-C; non-PTY stdin is not
a signal, so the worker records cancellation intent without writing Ctrl-C
bytes. After that grace, exact process holders may be enrolled even without
exit proof when every owner attempt is closed with no pending quiescence,
whatever its outcome (completed, cancelled, failed, superseded or awaiting
action), or its direct request returned, and no unrelated holder or mutation
admission remains. This backstop ignores the idle window, input waits and
pending human requests: the box would die at the deadline anyway. An outstanding
reconciliation claim does not grant writer authority or block this deadline
capture. The provider is terminated only after the current workspace generation
is captured; remaining commands settle `provider_deadline_containment` with the
same terminal event and notice. Supervised commands keep their separate proof
gate. A prior explicit stop remains immutable; deadline intent starts its own
grace. The two-minute grace applies only to provider-deadline rotation; any
lease may still meet the idle rule above.

**The pre-deadline save is mandatory.** The orderly backstop above
can wait forever: a command whose stop request or reconciliation never ran, an
owner whose quiescence receipt is still pending, a sibling attempt that holds no
holder, or a request whose owner vanished each refused enrollment (and an open
request refused the zero-holder drain's capture) until the provider killed the
box uncaptured. Inside `sandboxDeadlineMandatoryCaptureLeadMs` before the
stamped provider deadline of a lease with any requested rotation (an earlier
operator rotation keeps the due deadline rotation from being stamped separately) (the
legacy command stop grace, the full drain capture budget and two reaper periods,
never more than the rotation lead; about 13 minutes with a 10-minute
drain capture budget), the save no longer waits for any of that. Enrollment then needs
only that every holder is a process holder of an active, unsupervised process
on the exact box route (a live turn, viewer, direct request or interaction still
owns the box, supervised commands keep their separate proof gate, and an
operator reaper hold still pauses it), and records
mode `forced_deadline` (`opengeni_sandbox_command_containment_total` outcome
`forced_deadline_enrolled`; the reason stays `provider_deadline_containment`).
A zero-holder drain claim in the same window does the same for its open
requests. Every request still open on the exact box is recorded in
`sandbox_leases.deadline_forced_admission_ids` (migration 0676), which drain
publication excludes like enrolled command parents; the cold commit rejects
exactly those requests only after the box was terminated, and a trigger clears
the set on a new epoch or instance and on cold. Drain publication also ignores
open requests left on an older epoch or instance of the lease, which cannot race
this box's capture. A command that exited but was never reconciled settles as
contained rather than with its exit code. A file being written
at that instant may be saved half-written, and unlike a warm checkpoint this
also applies to tar-style captures, which then read files one by one while such
a request may still run; the box would otherwise die with everything since the
last checkpoint.

Historical containment cannot reconstruct an execution ID the old adapter never
retained. A command whose owner cannot recover its terminal receipt remains a visible capture blocker;
operators must reconcile the exact command/provider identity rather than replay
unknown side effects or clear holders by age. No new process is launched by probing.

Migration 0419 records the exact launch turn, attempt, and execution generation
when either provider adopts a background command under the existing attempt
fence. Terminal results resolve that immutable receipt, copy only eligible
same-session successor delegations, and retain the causal human for normal
personal-resource admission. Legacy managed commands can prove the same tuple
through their retained process; legacy Connected Machine commands with no receipt
remain unattributed. A timeout similarly inherits its exact waiting turn.
Different causal turns claim separately. No path substitutes the newest human,
extends a once grant, or bypasses live revocation.

Both command readers accept `commandId`, an optional opaque `cursor`,
`waitSeconds` (0–50; defaults 0 for read and 45 for wait), and `maxOutputBytes`
(4–65,536; default 16,384 UTF-8 output bytes). They return ordered stdout/stderr
chunks with `nextCursor` and `hasMore`, plus durable state and exit code. Keep the
cursor even on an empty running page. Retention metadata describes the stored
source and any detected gaps; unknown completeness and an empty page do not
prove that a command produced no output. Older output that was never persisted,
removed output, and oversized legacy events cannot be reconstructed by a read.
The API reads persisted output. In the live owning runtime, the trusted
first-party tool path authorizes through that API before refreshing the exact
owned command, then reads the newly retained output through the same API. Model
calls and Codemode use this path; third-party lookalike tools do not. Outside
that owning context, native reads and background reconciliation refresh the
stored snapshot. An empty running snapshot can therefore precede capture of
bytes already produced by the process.
If a live refresh encounters a recognized temporary failure, the runtime
reauthorizes and rereads the API instead of discarding retained output.
Recognized temporary failures are transport outages and a provider observation
that missed its bounded read window when the provider marks another read of the
same invocation safe. A `command_read` or `command_wait` keeps its requested
wait (ending, like the API wait, when the commands settle or the API reports a
yield, not on new output) and refreshes each still-running command again on its
ordinary one-second cadence; that is a read, never
a Start or stdin replay. A still-running result whose latest refresh failed,
or went unanswered for five seconds, reports `freshness.status:
"refresh_unavailable"` and `retryable: true`; a refresh cut off only because the
wait ended does not count once the machine has answered during it. This is a
freshness warning, not proof of command failure or completion. Authorization,
consent, fencing, integrity, unclassified errors, and observation failures that
do not permit another read (for example, a provider that discarded the
invocation's observation state) still fail closed.

Typed runner failures are distinct from the process exit code: a runner may
report an output/spool failure alongside exit code zero. Migration 0417 adds
bounded `runner_failure` metadata to the command row so later reads and
completion notifications preserve that distinction after the live reader is
gone. Apply this rolling migration before starting readers that select the new
field; do not infer successful completion from exit code alone.

Repeated reads by the same live command client retain only an in-memory replay
frontier, incremental integrity state, and UTF-8 decoder state after successful
capture. They do not retain the full output prefix. Failed capture discards that
optimization and permits replay of retained truth; it grants no runner garbage
collection authority. A fresh client, including a new reconciliation claim,
still replays the retained prefix and performs idempotent capture. Its work is
proportional to retained command output, not bounded by the API output-page size.

Connected Machine capture preserves stream identity. SDK native readers can
return merged output; those retained chunks explicitly report merged stream
fidelity rather than reconstructing stdout/stderr. Local and Docker numeric
process handles remain owning-context only: their process
maps are not durable recovery locators. Recoverable managed handles and
Connected Machine operations support background capture; missing or
provider-truncated bytes remain unrecoverable. Connected Machine has no stdin
transport.
The native `command_input` tool accepts the owning context's numeric
`session_id` and nonempty `chars`; it uses the existing fenced stdin mutation
path. It does not accept a durable command UUID or use history as input authority.
