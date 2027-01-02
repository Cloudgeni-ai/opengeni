# Run lifecycle: turns, goals, and memory

Subscription failover keeps the accepted turn model and authority immutable.
For portable sessions, the enabled serving path records a per-generation
serving policy, then obtains a lease before recording
`subscription.account.selected` or `subscription.account.switched`. A pending
recovery target is not a completed switch. Recovery checks unresolved model
requests and preserves canonical history; only the outbound request projection
removes another provider's opaque artifacts. The control worker resolves the
current metadata-only catalog and re-evaluates the full eligible pool for a
parked turn. Stored candidate-provider hints accelerate wakes but grant no
authority. Missing model mappings leave the capacity wait for an actionable
claim-time failure rather than waiting indefinitely for unrelated quota.
See [the subscription contract](subscription-accounts.md) and
`apps/worker/src/activities/agent-turn/subscription-serving-capacity.ts`.

This is the orientation for how an Opengeni agent run actually executes over
time. It ties together three subsystems a contributor touching the session
workflow, the worker activity, or the runtime must keep straight. Code wins
over this doc; the canonical sources are `apps/worker/src/workflows/session.ts`,
`apps/worker/src/activities/agent-turn/` (orchestrator `run.ts`), `packages/runtime/src/runs/`,
`packages/runtime/src/model-input.ts`, and `packages/runtime/src/run-events.ts`.

## Turns

Workspace/member [usage allowances](usage-allowances.md) reuse edge admission,
claimed-turn admission, and the post-response budget valve. Credit debits and
allowance counters commit together; descendants and service-created continuations
retain the accepted turn's initiating human. Pure-service work has no member
ceiling. Externally funded work with no credit debit consumes no allowance.
An exhausted allowance emits typed scope/reset details, completes the segment
with the existing `budget_exhausted` marker, keeps the session usable, and pauses
an active goal with reason `allowance` in the settlement transaction. No
pre-call reservation or event-scan admission is introduced.

The model producer's pre-wire barrier waits for the preceding response's credit
settlement and frozen-human allowance check, then rechecks admission before
dispatch. Consumer event iteration alone cannot fence the SDK's next request.
Delegated Send/Steer checks target allowance after exact receipt replay and before
fresh acceptance or interruption, under the existing command locks.

A paid compaction commits its summary/checkpoint and cost before admission is
rechecked for the frozen turn's workspace and initiating human. An exhausted
allowance stops before another title or inference request; retained compaction
truth is not replayed or discarded. Goal-continuation admission resolves the
same latest-finished causal row under the session/goal locks as materialization,
so a newer-started turn cannot lend a different member's allowance to the
continuation.

Workspace control revisions never move backwards. Migration 0505 repairs heads
behind retained control events by advancing only the revision, preserving pause
state, timers and event history. Fresh browser streams start at that head; old
pause/resume events must not replay as current UI invalidations on every load.

Externally owned SDK history preserves retained messages across opaque compaction
checkpoints in both provider input and returned history. The turn history sink
checks the identities and order of its durable prefix before advancing its append
cursor; database position conflicts succeed only for the same turn and exact
canonical item. Provider dispatch and successful settlement require this check.
Provider-loop and stream-consumer checkpoints serialize through the same sink:
each reads history and its watermark only after the preceding checkpoint settles.
They retain their individual durability requirements and errors; a failed save
does not prevent the next caller from attempting persistence.
Fresh history inserts verify their persisted representation through `RETURNING`;
only conflicting positions require a separate read. This keeps numeric-position
RLS scans out of the ordinary append path without weakening retry verification
or the exact-attempt write fence.

A **turn** is one logical unit of agent work inside a session: a waiting
human/API prompt, an approval or structured-input response, or one coalesced
internal-update batch is processed until the agent reaches a natural stopping
point. Human/API prompts remain the only reorderable prompt rows. The same
compact queue surface also projects canonical pending machine inputs, attached
to the prompt they will join or grouped as standalone incoming updates. Goals,
child results, and lifecycle notices remain internal machine inputs. A pure
scheduled-occurrence batch that creates a standalone scheduler-owned turn is
the deliberate model-facing exception: its durable history item uses the `user`
role so the model receives a fresh task boundary, with exact task/run/update ids
and an instruction to refresh mutable external state. A scheduled occurrence
attached to an existing human/API turn remains system-role context. The fresh
task boundary never impersonates a human in backend authority: the turn
initiator remains the scheduler service and its frozen causal-human,
personal-connection, provider-account, audit, and settlement facts remain
unchanged. Codex capacity recovery preserves the current logical turn directly
and is neither a queue row nor an internal update. One execution attempt runs as
one non-retryable Temporal `runAgentTurn` activity. Inside the activity the
OpenAI Agents SDK loop makes as many model calls and tool calls as the work
needs.

An empty or whitespace-only final after tool execution or a completed goal,
with no input/approval wait, receives one durable developer-message handoff in
the same logical turn. The worker checkpoints the original response and tool
results first, then continues from that truth without replaying completed
tools. The turn-scoped marker survives recovery and compaction; a second empty
final settles `turn.completed` with `emptyFinalReply: true`. The timeline shows
an informational notice, and SDK chat replies expose the marker and notice.
It does not claim a deliverable was sent, fail or pause the goal, or defer later
child-result wakes; active goals retain normal continuation eligibility.
This bounds only the handoff correction, not legitimate
run length or tool work, and introduces no Temporal retry or history rewrite.
Explicit `wait_for_input`, approvals, and maintenance compaction remain exempt.
Completed hosted-tool history also establishes handoff eligibility, including
after attempt recovery. The durable developer reminder stays exact; Chat
requests project its structured text to a Chat-native system string without
rewriting stored history.

Each accepted turn also freezes a content-free **surface**
(`session_turns.surface`, `SessionTurnSurface` in
`packages/contracts/src/product-analytics.ts`): the product surface its request
entered through (`web`, `slack`, `api_key`, `embedded`, `scheduled`, `agent`,
`voice`, `site`, `automation`, `mcp`, or `system`). It is an analytics label,
never authority, and is immutable after admission (migration 0533). Entry points
that know their surface pass it explicitly (Slack, realtime voice, automations,
maintenance); core derives the rest once from the verified access path in
`packages/core/src/turn-surface.ts`. A scheduled occurrence claims `scheduled`
and another agent's message or Steer claims `agent`; every other internal turn
(goal continuation, child results, command results, wait timeouts, compaction)
inherits the surface of the session's latest started turn. `origin`
(`session_turns.source`) keeps its existing meaning, so a scheduled turn still
has origin `system`.

After execution ends, every physical finalization stage has a five-minute
containment deadline, including normally completed turns. For `workspace_snapshot`
only, a warm Modal tar reader making progress gets five minutes from its last
successful spool write, never extended past the reader's one-hour budget.
Lease renewals and heartbeats are not progress. Neither expiry nor progress
releases a holder; the finalizer still joins the physical capture. This is not a
run-length limit. Heartbeats report `finalizing` and the current bounded
`finalizationStage`; slow and containment logs carry the same hashed attempt
`correlationId` as worker execution, never raw session or attempt IDs or metric labels.
Tool-writer logs also sample the fence's closed `writerKinds` set (tool call,
shell session, pending shell start, remote operation) and registration count;
command text, numeric handles and provider locators are never logged.
Grafana exposes stage occupancy and thirty-second slow-stage observations;
the bounded containment log and worker restarts identify actual exits.
A Connected Machine operation whose foreground consumer has ended can release
its writer through committed durable stop-request adoption on the original
connection. Cleanup retries this handoff independently of transport observation;
failed adoption, a cancellation request alone, or an unknown outcome cannot
release the writer. A stuck writer drain is never detached to release a successor. At the deadline,
the host stops polling and requests the ordinary graceful worker shutdown. Other
live turns checkpoint and resume the same logical turn on a healthy worker,
without spending their unexpected-worker-death redispatch allowance. The
standalone host arms its existing role-specific process-exit backstop alongside
Temporal's shutdown ceiling for a writer that cannot quiesce; heartbeat recovery and durable
retained-process proofs still govern its admission. Temporal force shutdown only
rejects `Worker.run()` and cannot stop JavaScript activity promises. Embedded
service hosts own their fatality policy through `terminateWorker` or an equivalent
boundary; bare activity embedders must supply `requestWorkerDrain`. Activities
never exit the shared process. The deadline resets only when cleanup advances
to another stage and
is disarmed when the finalizer exits, including exceptional exits. Publishing a
quiescence receipt does not disable containment for later housekeeping.
The `quiescence_receipt` stage is entered only after physical quiescence and
only commits to the database, so exiting the process stops nothing there. At
its deadline the activity stops heartbeating for good instead (logging
`outcome: "released"`): the engine
reports just that attempt lost after its heartbeat timeout and recovery
replaces it, while the other turns on the worker keep running. If the stage
is still stuck one more deadline later, the worker is contained as above.
A turn activity heartbeats from the moment it starts, including while a new
worker's services start, so a claim slowed by the database is not taken for a
dead worker. A claim still unfinished after `TURN_CLAIM_STALL_MS` (10 minutes)
is taken for stuck: it stops heartbeating and logs
`turn claim stalled; releasing attempt to recovery` (`outcome: "released"`),
so the engine recovers the attempt as for a dead worker. If that claim returns
after all it heartbeats again, which is how the engine's cancellation reaches
it. Cancellation is observed at the claim's admission wait and after its
database steps, not inside them.
Attempt-private secret-file deletion is best-effort work outside this join:
after writers drain, deletion starts against every exact backend that received
files, without resolving the current route or entering workspace capture
admission. A pending provider deletion cannot hold activity completion or cause
worker containment; late failures are observed. These attempt-scoped paths live
outside the workspace and are never read by a successor. Run-credential
generation/pointer deletion is still mandatory, successor-safe workspace work
and remains in `credential_cleanup`; it is not detached. Slow and containment
logs distinguish handoff, clear admission, command execution and settlement
without resetting this stage's deadline.
Host containment intent survives a Temporal finalization exception that masks
its force-timeout error. The lifecycle reports `force_stopped`, keeps the SDK
exception as the cause, and the standalone entry point labels its nonzero exit
as a force stop, not an unexplained fatal crash. No shutdown timing changes.
Closed attempts with unsettled workspace mutations or active, unadopted retained
processes also block admission, even when their logical outcome is `completed`.
The work peeker exposes the existing previous-attempt wait, and the final writer's
settlement re-arms the workflow wake. Independently adopted background commands
retain their own lifetime and do not hold this turn-cleanup gate.
Inference alone may resume on the same machine for a closed lease-lost attempt's
legacy Modal home-route `execCommand` admission with unknown provider outcome
and no retained locator. Exact actor, turn and execution generation must match.
The admission and physical quiescence remain unresolved; recovery tool results
tell the model to inspect actual state before replay. Accepted Pause/Steer
interruptions retain their independent receipt gate.

**Requests a crashed worker left behind no longer pin the box.** A
request whose holder is gone, that was never adopted as a retained process and
whose provider outcome is still unknown (`crashedWorkerOrphanAdmissionSql`) has
no owner that can admit more work, and nothing reliably settles it. Two owners
leave it: a turn request the database marked orphaned, and an API-direct request
(Files, Terminal, Browser and similar surfaces) whose API process died
mid-operation. A live direct request heartbeats its holder throughout and
settles before releasing it, so its admission outlives the holder only when the
holder reaper removed a dead request's holder. A turn request is marked
(`orphaned_at`, migration 1899) by the database itself, in the transaction that
makes it unsettleable: when its turn reaches a final status (completed,
failed, cancelled by Stop, superseded by Steer, withdrawn for an edit), since a
finished turn has no attempt left to settle it, or when its attempt closes
`lease_lost_recoverable`, since that worker is gone and the turn's next attempt
never adopts its requests. A deferred check refuses an open, unmarked request
of a finished turn at commit, so a new way of ending a turn cannot leave a
request pinning its box. This replaced a list of attempt outcomes that missed
Stop, Steer and turns that ended after an earlier attempt paused or waited. A
request of a paused or waiting turn stays unmarked while the turn can still
resume, because its owner may still be draining it. Stop and Steer drop the
turn holder eagerly, so a request their worker is still draining counts as
orphaned once the turn has finished; the capture and fencing rules below are
what keep that safe. Such a request used to refuse
every capture, idle drain, idle containment and provider-deadline containment
of its box, and to hold its attempt's quiescence open, until the provider killed
the box uncaptured; a Docker box has no provider deadline, so its lease stayed
draining for good. The predicate does not prove the owner is dead; safety comes
from what each caller does with it. Only a point-in-time capture may run around
such a request: a drain, which terminates the box right after, and a warm
capture, which records itself as having run around writers so the archive stays
one generation behind. A drain is point-in-time for Modal native snapshots and
for Docker, which removes the exact container before it reads the host
workspace (`providerDrainCaptureIsPointInTime`). The Docker stop needs the
durable ownership receipt in the lease envelope: if the capture then fails, the
next drain attempt re-attaches to the stopped container's workspace through that
receipt, and a returning turn restores the container on the same workspace.
Other tar-style captures keep the request as a blocker. Containment
enrollment and the containment/deadline quiescence checks ignore it. The drain's
cold commit rejects the exact request only after the reaper stopped the box (or
proved it gone), so a late settlement by a still-running owner is fenced, and
wakes the closed, unquiesced owner of every rejected request (its session is
locked in the canonical prefix first) so the ordinary quiescence receipt
reconciliation can complete. Attempts closed by Pause, Steer or cancellation keep
their requests as writers because the replacement attempt resumes the same box;
the holder clause is defence in depth. The physical quiescence receipt itself
keeps the strict predicate.

**Platform setup still running at finalization is settled by the writer
drain.** Lazy and eager owned-box setup (`lazyOwnedSandboxSetup`,
`eagerOwnedSandboxSetup`) make every sandbox write as a lifecycle command
through the attempt's tool-cancellation fence. Finalization joins in-flight
provisioning only briefly, so a setup waiting on an agent that stopped
answering (for example during a worker-shutdown interruption) can still be
pending when the proof-bearing release runs. That release used to refuse it,
drop the holder without proof and leave its admission open for good: the
closed attempt then kept `writer_pending` true, so neither its recovery nor
any later turn of the session was ever claimed. A pending mutation registered
with the exact fence that the attempt's writer drain cancelled and quiesced is
now covered by that drain: the drain stopped or durably handed off each of
its commands, and the cancelled fence refuses every later one, so whatever
the setup still waits on cannot write to the box. The release then settles
the admission `rejected` as for every other drained writer, on every backend.
Any other in-flight mutation, a setup whose outcome is unknown, and a release
without that drain keep the admission fenced.

**Any request a turn worker left behind is settled once that worker has
provably exited.** A turn worker that is shutting down cancels its turn with
WORKER_SHUTDOWN, closes the attempt `interrupted_recoverable` through its own
`worker_shutdown` recovery request, and then drains its writers. If the
process dies before that drain (for example a restart that cuts off a file
write), the request it had in flight stays open with no provider outcome. A
worker that dies outright leaves the same open request behind when the
workflow closes its attempt after the heartbeat timeout. The reaper removes a
closed attempt's holder and no retained process adopted it, but the
crashed-worker rule above rejects such requests only in the cold commit after
the box stops. A compute box is never drained for being idle, so on a warm box
nothing ever settled the admission: `writer_pending` stayed true,
`reconcileSessionAttemptQuiescence` returned `pending` on every wake (the
session was in the recovery path the whole time; only this gate held it), and
the session never resumed its turn or claimed another turn, Steer or message.
Any kind of request does this: an editor or file write, a command, stdin,
owned-box setup.

Neither a settled Temporal activity nor a missing holder proves the worker
exited. The holder of a closed attempt is removed at once, and Temporal reports
a cancelled activity settled while its code may still be running, which is the
live-worker case the drain above protects. Time does. A worker-shutdown
closure follows the worker's shutdown signal, and a standalone worker process
exits within its process-exit deadline of that signal (`processExitDeadlineMs`,
the force time plus a margin, about two minutes by default) whatever its drain
does. A worker-death closure (`lease_lost_recoverable`, or `failed` with
`worker_death_redispatch_exhausted`) is recorded only after Temporal's
heartbeat timeout, so the worker had already stopped heartbeating for that
long. An attempt whose activity returned without settling its turn (the same
`lease_lost_recoverable`, or `failed` with `attempt_returned_exhausted`) had
ended its code before the closure. A closed attempt admits nothing new, and every request a worker sends
to a provider ends with its own request timeout well inside that window. So
`reconcileSessionAttemptQuiescence`, before it evaluates the attempt, settles
every one of the attempt's own requests `rejected`
(`settleExitedWorkerAdmissions`) only when all of these hold:

- the caller proved through Temporal that the attempt's exact activity is
  settled;
- the attempt closed `interrupted_recoverable` through its own
  `worker_shutdown` recovery request, by worker death, or by returning without
  settling its turn, with no Pause/Steer
  interruption row, at least the turn worker's process-exit deadline ago (the
  control worker passes `workerProcessExitDeadlineMs` from the turn shutdown
  timing; without it nothing is settled);
- the admission is unsettled with no provider outcome, its holder is gone, no
  retained process adopted it (a retained command settles by its own exit or
  loss proof), and, for owned-box setup (`lazyOwnedSandboxSetup`,
  `eagerOwnedSandboxSetup`), its turn has no `sandboxSetupOutcomeUnknown`
  marker (that turn deliberately waits for the box to be gone).

The request is rejected, never replayed: no provider outcome was observed. A
command it started may have finished or, on a provider that keeps a
disconnected command running, may still run untracked, like any process the
agent started in the background; the replacement attempt is told its previous
execution stopped before it finished and reads the workspace as it is. Setup
runs again on the box before any model work. The attempt then quiesces
through the ordinary receipt transaction in the same call, a worker-death
(`lease_lost_recoverable`) attempt as well as a worker-shutdown one (a
paused session parks idle there). Either
way the settlement enqueues a session workflow wake
(`exited_worker_admissions_settled`), so the workflow run that is about to
close comes back, resumes the interrupted turn or claims the next queued
input. Before the settlement runs at all, queued input wakes the session, and
the session-work reconciler wakes a recovering session whose attempt
closed more than two minutes ago and that had no wake for two minutes,
including a worker death (migration 1724).

Everything else keeps today's gate: Pause and Steer closures and cancellation,
whose replacement attempt resumes the same box; a closure still inside the
deadline; other recovery reasons (deadline rotation, route transition,
failover) and any other `failed`, which a live worker records; and requests
that a retained process adopted. An embedded host that runs the worker without
the standalone process-exit deadline relies on the same bound: its
shutting-down worker must stop running turn code within that deadline.

Drains, command containment and the deadline backstop keep
`crashedWorkerOrphanAdmissionSql` unchanged. They cannot see Temporal, and they
consider only unsettled admissions, so once the reconciliation settled the
request it no longer pins the box for any of them.

**Requests left on a retired box are settled once the box is proven gone.**
A stopped box's cold commit settles every open request, PTY and process it
leaves on its exact provider tuple, not only crashed-worker orphans (a
supervised process only when the provider was already missing; a box that was
not stopped keeps them all). Requests already stranded on an ended epoch
(legacy losses before exact loss settlement, or an older cold commit) are listed
by `opengeni_private.list_sandbox_ended_epoch_blockers(limit)`: open Modal
home-route admissions whose lease has a later epoch and a different instance,
with no active retained process on the tuple. An open PTY always belongs to an
active process on its exact tuple, so it stays with that process. Lease
succession alone is not proof the old box is gone, so the reaper inspects the
exact historical sandbox and settles a tuple only on a terminated observation
(`settleEndedEpochWorkspaceBlockers`: requests rejected, never replayed; closed
unquiesced owners woken, including the owner of a command whose own stdin
request was left open). Running, NotFound (deletion or a rotated credential
workspace) and probe failures keep the rows. Each sweep lists up to 200 tuples
in random order and probes them for at most one minute of the tick; a box whose probe
did not prove it gone is retried with exponential backoff (5 minutes doubling to
6 hours), so a box that never yields proof costs a probe a few times a day, not
every tick. Tuples with an active process stay with retained-process
reconciliation.

**Unknown sandbox setup on a retired box resumes once the box is proven gone.**
A turn whose setup start outcome is unknown waits, recovering, for physical
proof that nothing it may have started still runs. The exit of the setup's
retained process is one proof. A start that failed before any process was
recorded leaves nothing to exit, so the same terminated observation of the
exact historical box is the other: the reaper lists such turns through
`opengeni_private.list_sandbox_ended_epoch_setup_uncertainties(limit)` (an
active recovering turn of a directly unpaused session, its closed and quiesced
attempt, no active process, and every setup request on one Modal box whose
lease has a later epoch and a different instance), probes that box with the
same per-box backoff, and on a terminated observation calls
`reconcileCompletedSandboxSetup` with that exact box. It revalidates every
condition under the canonical locks, retires the marker, appends
`turn.recovery.requested` (`sandbox_setup_physically_settled`) and wakes the
session, so the same turn reruns its idempotent setup. Nothing is replayed.
Running, NotFound, a different box, or a lease still on that epoch is never
proof, and a refused reconciliation backs off by turn.

That box must actually go away. Its setup request never settles while the box
lives (no exit can be observed for an unknown Start), and the idle drain
refuses to capture around an unsettled request, so before October 16, 2026 a
box with no holder ran until the provider deadline. For a point-in-time (Modal
snapshot) capture, the draining capture claim now treats a home-route setup
request (`lazyOwnedSandboxSetup`/`eagerOwnedSandboxSetup`) as abandoned once
its owner attempt has been closed for the idle grace
(`OPENGENI_SANDBOX_IDLE_GRACE_MS`, at least one minute), its turn is recovering
with no active attempt, on the attempt's generation, with the exact
`sandboxSetupOutcomeUnknown` marker for that attempt, and no process of that
attempt is active. Only when every remaining unsettled request qualifies are
they recorded in `deadline_forced_admission_ids` and handled exactly like the
mandatory pre-deadline save: the workspace is captured around them, the box is
terminated, and the cold commit settles them. The ended-epoch recovery above
then resumes the turn on that saved workspace. Any other unsettled request, and
every tar-style capture (which could read a box that is still writing), keeps
waiting; the scope is deliberately limited to the case whose turn is known to
wait for the box. The mandatory pre-deadline save itself no longer requires a
stamped rotation on a draining lease: due rotations are only stamped on warm
leases, so a lease that was already draining was killed uncaptured at the
deadline and its resumed turn failed as unrecoverable.

A resumed attempt may attach another atomic internal-update batch to the same
logical turn after its resolved open suffix. Each delivered update retains its
own batch's durable history-item receipt; a turn-wide update query can therefore
span multiple batches. Model input reads those batches from canonical history
in position order, never reconstructs them from update rows, and never requires
one shared history-item id across the whole turn.

Provider safety refusals terminate the turn with `provider_safety_refusal` and
the original diagnostic. They are neither temporary provider unavailability
nor credential failures, even when carried by a 5xx response. Same-turn recovery
and account rotation must not replay them.

Session display titles are durable session metadata, not a truncation of model
history. Creation and migration use `New conversation` only as the durable
marker that semantic naming is still pending. Human-facing clients render a
short, sensitive-safe opening-prompt preview while that marker (or a legacy null
title) remains. Unsafe leading lines are skipped, so a pasted URL followed by a
normal request still gets a useful immediate label; if no safe prompt line
exists, a short session reference keeps rows distinguishable without exposing
prompt bytes. The preview/reference is display-only, never persisted or searched
as title metadata, and the client naturally yields when `session.title_set`
arrives.

The first-party `session_create` tool is the bounded exception for an
agent-created child: the manager may provide a concise semantic title, and an
omission derives one from the delegated goal or initial message through the same
sensitive-safe automatic-title normalizer. The title row mutation and
`session.title_set` event commit in the child's atomic initial-state transaction,
before its first turn can wake. Public REST/SDK creation does not gain a title
field, and a human title still wins over every automatic write. If every child
candidate is rejected as sensitive or unsuitable, the ordinary pending marker
and first-turn self-heal path remain.

While a session still has the pending marker, and its exact selected first-party
tool and permission policy permits `set_session_title`, the production runtime
removes that operation from the model-visible catalog for the attempt and starts
one bounded, tool-less title request beside the ordinary response stream. The
sidecar uses the same resolved provider and credential authority, receives only
a bounded conversation opener, and is metered as its own model call. It requests
the model's lowest runnable reasoning effort with a 512-token output budget,
which leaves room for reasoning before the title. A response stopped by that
limit keeps only whole words; if reasoning still uses the whole budget, no title
is saved and a later eligible turn retries. Inline `<think>` reasoning before the
answer is dropped. Every provider route sends one direct request outside the
agent runner, as the compaction summarizer does. The main agent does not wait
for a title tool result or make a title follow-up model call. When the main
stream reaches normal settlement, the worker waits for the already-running
bounded sidecar and joins it without cancelling. Exceptional or
cancelled exits abort and join any still-pending sidecar, then persist any
already-completed candidate and checkpoint its separate Codex request custody
before failure settlement tests same-turn recovery. A discarded result can
checkpoint only an observed complete response; a still-pending or unknown
request retains its replay fence. A completed candidate
then uses the canonical title mutation, which updates the session row and
appends `session.title_set`. Generation or persistence failure leaves the safe
pending marker in place, and a human title remains protected from every later
automatic write. Historical fallback sessions therefore self-heal on their
next eligible model turn.

For non-null agent configurations, title generation is a runtime mechanic:
selection of `set_session_title` is not required. Session-control permissions and
the provider-route exception below still apply; null configurations retain the
exact selected-tool rule above.

The managed OpenRouter free route sends no title request at all. A turn whose
resolved provider is the deployment-funded OpenRouter provider serving an
upstream `:free` variant (`isManagedOpenRouterFreeRoute`) spends one deployment
key's OpenRouter per-minute and per-day request limits, which every user's
turns share, so the attempt starts no sidecar, promotes no title tool, and
keeps `set_session_title` out of its catalog while the pending marker remains.
Web, SDK, and Slack keep showing the safe prompt preview. The next eligible turn
on any other route, including a workspace or organization OpenRouter
connection, titles the session.

`OpenGeniRuntime.generateSessionTitle` is a rolling-compatible optional seam.
Older or custom runtimes that do not implement it retain the prior attempt-local
`set_session_title` tool plus a one-shot title request, so an embedding host
does not silently lose automatic naming during an upgrade. That request rides in
the turn's operational notice, a history item stored where it was sent, never in
the system prompt, which must stay identical across turns and requests. That compatibility
path remains serialized; the production runtime takes the parallel path. Neither
path runs on the managed OpenRouter free route.

Ordinary Send acknowledges locally before transport completion. The composer
freezes the exact text, annotations, resources, settings, and one
`clientEventId`, clears the visible draft immediately, and renders that snapshot
directly in chat when admitted toward execution, in the prompt queue when it
must wait behind work, or as `Not sent` after a definite rejection. Rapid
distinct sends keep distinct keys and preserve order: while the first admission
is unsettled, the next Send is provisionally placed in the queue and never
bounces between surfaces. An outcome-unknown retry first reconciles and reuses
the same key; a definite rejection retry receives a fresh key. Newer edits are
a separate draft shadow and survive the in-flight operation and remount. The
optimistic row disappears when the authoritative `user.message` arrives, so
HTTP-first, SSE-first, reconnect, and remount paths cannot create duplicate
visible messages.

The outside and inside composers are separate authorities. Before a session
exists, `new_session_drafts` owns the next session. Inside a session,
`composer_drafts` owns the next message for that actor/session; navigation and
workspace defaults do not copy policy between them. Send/Steer submits one exact
inside draft revision and the server rotates that row to a blank next revision
in the same transaction that freezes the queued turn. A human/operator composer
submission also saves its model, reasoning and latency as the chat's defaults,
with the existing `session.model_settings.updated` boundary. Autosaving alone
does not change those defaults; failed submissions and retries cannot reapply
an older choice. Web and native use this same admission path. Every queued turn therefore
retains its own text, resources, model, reasoning, and latency. Editing a queued
turn checks that exact snapshot back into the inside composer atomically, and a
nonempty composer is replaced only after explicit confirmation. An independent
session fork copies the source session's exact typed reasoning and latency; it
does not invent defaults or consult either composer.

Session detail/list and Insights model labels project the newest turn with a
durable `turn.started` event. Fresh actor drafts, omitted follow-up fields and
voice-end handoffs inherit that same model, reasoning and latency
policy through `packages/db/src/session-execution-policy.ts`, unless a newer
explicit settings/composer-submission boundary selects the stored defaults.
Turns accepted before that boundary cannot undo it by starting later.
Existing drafts and accepted queued turns
keep their explicit settings; a rejected admission never changes inheritance.
The stored session model settings change on an explicit settings command or
accepted composer submission, not merely when a turn starts. API admission freezes its
resolved policy so billing validation and the accepted turn cannot disagree if
another turn starts before the prompt transaction commits. A removed or blocked
inherited model requires a new selection, never a silent switch to the original.

Work that a voice call hands to the session uses the model, reasoning and
latency of the call owner's own composer. Every client with durable drafts
saves a pick there at once, so the server reads that draft for each delegation
and a change during the call applies to the next one. A draft without a pick
follows the chat's policy above. A typed message and a delegation are admitted
by the same function (usage limit, catalog, workspace model policy, spending
limit), and each accepted one counts as one run. A refusal starts no turn, and
the voice receives a `delegation_refused` error entry that says why. Using a
pick by voice does not make it the chat's saved setting. Connector accounts,
Your GitHub included, are those of the newest message the owner typed since the
call began, or else those the call began with. Canonical:
`packages/core/src/domain/prompt-model-admission.ts`,
`packages/core/src/domain/realtime-delegation-admission.ts` and, for accounts,
`packages/db/src/sessions/own-messages.ts`.

On the server, prompt acceptance remains one canonical Postgres transaction:
the user event, physically queued turn, immutable admission routing,
session/queue state, optional realtime mirror, audit receipt,
`agent_run.created` usage fact, and workflow-wake outbox revision commit
together. The response is built from those returned committed rows.
NATS and workspace-control fanout plus the immediate Temporal wake attempt are
scheduled only after commit and are not response-holding; durable event replay
and the wake outbox recover their failures.

One narrow Send exception prevents a conversational answer from getting stuck
behind a wait that has no live attempt. When the active, unpaused branch is in
`requires_action` or `waiting_capacity` (a turn parked on a used-up
subscription or an account to reconnect) and no admission block holds it, a
normal human or operator Send is promoted inside that same transaction to
Steer-equivalent replacement: pending human-input or approval state, or the
capacity waiter with its parked turn, is cancelled, the new prompt is inserted
at the head, and its routing is `accepted_for_steering`. This applies to any
caller holding `session.append`, so a follow-up sent during even a short
capacity wait replaces the parked turn instead of waiting behind it. Running
and recovering turns, and agent or machine input, retain ordinary Send queue
semantics. An explicitly paused branch also remains inert;
only Resume or an explicit Steer activates it. Resubmitting a checked-out queue
Edit also keeps ordinary queue placement: it is a revision of already accepted
work, not a new conversational answer to the active wait.

An owner-authored `personalResourceAttachment` is part of that same accepted
work transaction for create, Send, and Steer. The server derives the fixed
personal Variable Set/Sandbox Environment/selected Connected Machine closure from the locked session; callers never issue
a grant and then send work in a second operation. `once` is consumed against
the logical turn id, so every recovery attempt for that turn copies the same
immutable snapshot. It is never copied to a queue edit, goal continuation, or
machine-input successor; editing a queued once-bearing turn is rejected.
`session` and `always` remain live grant generations for later causal turns.
Revocation cannot erase bytes already injected into a running sandbox, but it
rejects every later resolution and recovery admission. Realtime session staging
does not accept this intent because it has no initial logical-turn boundary.

The same ordinary session can add and remove a realtime voice
conversational transport without creating a second session, queue, or workflow.
Starting voice freezes native MCP account bindings and personal delegations
from the authenticated request on `session_realtime_modes` (migration 0562).
Live delegation and end/expiry transcript-tail Steer copy that exact snapshot;
they never discover a later participant's accounts. Historical leases retain
their absent bindings and empty delegation receipts. Revocation and physical
provider authorization still run against current authority.
Only the authenticated browser owner/connection is exclusive. Human
composer/queue/Send/Steer, ordinary turns, recovery, compaction, goals, and
maintenance continue through their existing transactions and worker claims
while voice is active. Realtime and ordinary mutations still serialize on the
canonical PostgreSQL locks, but neither becomes an admission fence for the
other. Ending or expiring the owner commits `session.realtime.ended`; an expired
lease is also cleaned up lazily during a normal claim. The lifecycle is
canonical in
`packages/db/src/session-realtime.ts`, `packages/db/src/sessions/claim.ts` (its
steps are in `sessions/claim/`), and `apps/worker/src/workflows/session.ts`.

The ordinary web session composes this durable mode through one lifecycle
controller and a selected provider transport. Connected Codex keeps its native
WebRTC/V3 transport unchanged. AI Gateway models mint a single-use short-lived
browser token, connect through Gateway's normalized realtime WebSocket, and
translate only at the edge into the same pinned V3 bridge. Both therefore share
the same owner, connection epochs, ledger, context projection, delegation/Steer,
tail handoff, heartbeat, rotation, and recovery semantics. The already-mounted composer, Send/Steer,
model/reasoning/tool configuration, and queue mutations remain available while
voice is active. Its only persistent surface is a split voice action beside
Send: the primary click starts or ends the call, while the disclosure holds the
supported realtime-model choice, connection status, recovery actions, and dev
diagnostics. Realtime-model choice is intentionally independent from the
ordinary session model and remembers the user's last workspace choice. The
catalog groups Opengeni-managed Gateway, Connected Codex, and workspace-owned
Gateway models; unconfigured credentials remain visible but disabled.
The owner operation and browser proof are
scoped to session storage and never rendered or logged. Reload replays that
same operation and rotates only the dead browser connection. Without matching
proof, the surface truthfully remains lost-owner until an end/expiry event;
there is no status API or newly invented logical mode. Canonical:
`packages/sdk/src/codex-realtime-controller.ts`,
`packages/sdk/src/realtime-websocket-transport.ts`,
`packages/react/src/realtime/realtime-control.tsx`, and
`packages/react/src/app/routes/session.tsx`.

Codex Live and Azure live voice negotiate WebRTC. Every other voice model uses
one WebSocket path: `POST …/realtime/websocket` asks the provider registry in
`apps/api/src/realtime-websocket.ts` for the model's provider, which mints a
short-lived client secret and returns the socket URL, subprotocols, wire
dialect (`openai` or `ai-gateway`), and the complete session update the browser
sends unchanged. The browser transport only speaks the two wire dialects; it
holds no provider-specific configuration. A new OpenAI-compatible provider is
one registry entry. `/realtime/gateway` and `/realtime/supergrok` remain as
aliases of the same handler for older clients.

These providers delegate through one `delegate_to_session` function tool. The
browser answers that call at once with a fixed "running, answer not known yet"
output and later sends the agent's answer as its own `<execution_result>` user
item plus a response request; progress is held as `<execution_progress>`. A
delegation is never left as an open tool call while the agent works: Eleven
Realtime waits only about 20 seconds for a tool result before letting the model
continue without one (which then invented answers) and drops a later result
for that call. Canonical: `packages/sdk/src/realtime-websocket-transport.ts`.

A provider runs one response at a time and refuses a request made while one
runs. An answer therefore waits in the browser while a response runs or the
person speaks, and is then sent together with one request, however many answers
wait. Only that response settles it: Eleven Realtime leaves client text unread
in the responses it starts itself. A refused or failed request is made again,
an interrupted one is settled by the reply to the person, and every wait has a
limit in case an event never arrives. A response still being played counts as
running: Eleven Realtime sends half a minute of speech within seconds and ends
the response when it has been played. Until the answer is spoken the channel
reports `bufferedAmount` above zero, so the ledger does not record it as
delivered and a replacement connection is sent it again. When the person
interrupts, each output item is truncated at what was heard of that item.
Eleven Realtime takes up to a second to cancel the response and sends audio
until then: the rest of a response already heard is dropped, and one not heard
yet waits to see whether it is cancelled.
Canonical: `packages/sdk/src/realtime-response-requests.ts`.

Eleven Realtime (`workspace-elevenlabs/eleven_realtime_v1_max`, the default,
and `…_v1_mini`) is one such entry, billed to the workspace's own ElevenLabs
API-key connection (`api.elevenlabs.io`, credential role `elevenlabs`). The
mint is authoritative: ElevenLabs applies the minted instructions, delegation
tool and audio settings at `session.created`, so the entry returns no session
update. ElevenLabs accepts only `semantic_vad` turn detection (we use high
eagerness). Its conversation language (`audio.input.transcription.language`)
sets both what the model hears and the language it replies in; without one it
guesses, and for example hears Norwegian as Danish and answers in Danish. The
catalog therefore lists the 90 languages Eleven Realtime accepts as the
model's `languages`, and for such models the browser sends the person's
language with every connect request: their choice from the voice menu's
Language page, else the app locale, else the browser language. The broker maps
that BCP 47 tag to ElevenLabs' code (`nb-NO` and `nn` become `no`, `pt-BR`
becomes `pt-br`) and omits an unsupported one, since ElevenLabs refuses unknown
codes. Models that detect the spoken language are sent none. Its transcripts
carry expressive audio tags such as `[calm]`, so the answer sets
`transcriptAudioTags` and the browser strips them before ledger sync.

Voice settings are generic across WebSocket providers. Each registry entry
declares what it offers (`voiceOptions`): Eleven Realtime takes its built-in
voices (default `brian`) or the id of any voice in the ElevenLabs account's My
Voices (`customVoice`; a voice-library voice must be added there first, or
ElevenLabs rejects it and the connect fails with
`ELEVENLABS_REALTIME_VOICE_UNAVAILABLE`), a conversation language and turn
eagerness (`low`, `medium`, `high`; default `high`); AI Gateway models
take their upstream family's built-in voices (OpenAI or xAI); SuperGrok takes
the xAI voices (default `eve`). Speed is not offered: no provider accepts it on
this path. The realtime model catalog lists these as `voices`, `customVoice`,
`languages`, `turnEagerness` and `voiceDefaults`, plus the workspace's saved
values as `workspaceVoiceSettings`. Workspaces save settings per model in the
workspace setting `realtimeVoice` (merged per model id; `null` removes one),
from Settings > Models > Voice or `updateWorkspaceSettings`. A connect request
can carry its own `voiceSettings` (an embedding app's settings, with the
language the person picked in the voice menu on top). The broker resolves each
field from the request's `voiceSettings`, else the workspace's setting for the
model, else the provider default; the language falls back further to the
request's `language` (the person's app language). A value the provider does not
offer is dropped, never sent. The workspace read runs alongside the provider's
credential load, so it adds no time to connecting.

Voice startup overlaps its waits. Starting voice from the new-chat page calls
`prestartSessionRealtime` right after the session is created, so begin,
negotiation and the socket open while the session page loads; that page's
`useSessionRealtime` adopts the running controller (same workspace, session and
model) and consumes its `?realtime=` autostart instead of starting a second
call. The controller asks for the microphone alongside the begin request, and
the WebSocket transport prepares capture while the server mints the provider
session; audio is sent only once the socket is open and configured. Capture
uses an AudioWorklet that sends 20 ms frames (a 4096-sample ScriptProcessor is
the fallback where blob worklet modules are refused), so the provider hears the
end of speech without waiting for a large capture block. A delegated turn's
result is pulled as soon as the session reports the turn's outcome (agent
message completed or a terminal turn event); the one-second ledger sync remains
the fallback.

Finite provider calls are hidden behind connection generations, not new
realtime modes. On Opengeni's configured conservative proactive-rotation interval, or after a dead or
disconnected peer, the controller reuses a healthy microphone stream and
negotiates one replacement beside the active connection. PostgreSQL permits
exactly one `active` connection and one `negotiating`/`ready` replacement for a
mode. The browser activates the replacement only after its data channel opens;
that transaction advances the connection epoch, retires the old row, and keeps
the same realtime id, owner, lifecycle, and durable V3 ledger. During rolling
deployment, clients that omit the new browser-activation marker retain the old
immediate-activation behavior; hardened clients always require the two-phase
proof. Startup replay and Opengeni client-delivery ACKs remain bound to the promoted connection,
and browser generation fences make late answers, duplicate callbacks, and old
peer events inert. Failed preparation leaves the old healthy peer active;
recovery uses bounded backoff and terminal conflicts permanently stop its retry
loop. Stop, reload without owner proof, and concurrent timer/network failure
all abort pending negotiation and release peers, timers, media, and playback.
A due proactive rotation waits for a quiet moment instead of cutting the voice
off: the voice is not speaking, no reply audio is playing (transport-buffered
playback, or received WebRTC audio energy), every update sent to the connection
is confirmed delivered, and neither side has said anything for three seconds. It rotates anyway five
minutes after it fell due (twenty minutes into the connection by default),
which stays well inside the shortest documented provider session lifetime
(thirty minutes, for GPT-Live in a Microsoft Foundry voice agent; OpenAI and
Azure publish no figure for GPT-Live itself). Recovery from a dead or
disconnected peer is never deferred. It asks a GPT-Live session to close first,
for its last words. Over a path that is gone the session can't confirm that, so
recovery waits for it once, at most five seconds.

A session can also die while the browser still reports a healthy connection,
because the provider's network end goes on answering. GPT-Live and Codex Live
send sound all the time, silence included, so the call counts the packets that
arrive. When none has arrived for five seconds the session is given up: it isn't
waited for, later news of its connection changes nothing, and the call
reconnects like after any other loss. That takes steady sound first, and says
nothing on GPT-Live standby, on a transport that doesn't send all the time,
where packets aren't counted, or for time in which the page or app was asleep.
If a session that was given up confirms its close after all, it was alive, and
the rule is off for the rest of the call. So it is after two sessions within a
minute on a transport that can't confirm a close.

The first reconnect is immediate. When the new session is lost before it has
lasted a minute, the next waits 10, then 20, then 30 seconds, because every
accepted start uses one of the few a minute that all callers share. The waits
start over once a session has lasted a minute. Until one has, a call that lacks
a working session for three minutes in all ends and says that the voice service
couldn't be reached. The time of a session that works for 15 seconds or more
doesn't count, and when it is lost the call goes on for at least as long as it
worked, so a short drop doesn't end it. A refusal as busy keeps its own waits and
limit.
On the server the lost connection stays open until its successor is activated,
so the reconnects start no extra minutes, however many there are.

A GPT-Live session gives its last words only when it is closed, so it is closed
once its planned replacement is accepted, not before. The replacement connects
without the microphone while the call goes on in the old session, and waits up
to 15 seconds for a quiet moment. Then the old session gets no more updates, the
microphone moves, the old session is closed, its last words are stored while it
still owns the ledger, and the replacement is activated and silently told what
was said since it was requested. If the voice was still speaking at the
twenty-minute deadline, it is heard until it has finished. A replacement that is
refused, late, failed or without a quiet moment is dropped without a word and
tried again after the service's `Retry-After`, otherwise after a minute; the
server is told, so its connection is closed there and then. If the
old session ends by itself meanwhile, the call says it is recovering and the
replacement takes over as soon as it is accepted. A host whose transport can't
hold the microphone back (no `RTCRtpSender.replaceTrack`) still closes the old
session first.

Hanging up is over in the browser at once, also in the middle of a switch, and
does not wait for the provider or the API: the old connection, muted and without
a microphone, is drained, flushed and ended in the background, tried again every
second for 40 seconds, and never renewed. If the API can't be reached, the
30-second lease ends the call. The expired row is settled by the next begin,
renewal, end or turn claim, and its voice minutes stop at the last renewal. A new
call waits for the old one's first end attempt, since a session has one voice
owner, and says so if the API can't be reached.

The same-browser owner record also carries a versioned, bounded delegation
replay journal. A delegation snapshot is written before it enters the bridge
queue; successful sync advances the journal from the exact pending entry to its
accepted item identity before in-memory acknowledgement. Reload recovery
requeues pending snapshots without rereading host context and suppresses
accepted provider duplicates. Malformed, normalization-changing, oversized,
over-count, or unwritable journal state fails closed and stops that connection
generation instead of mutating or dropping durable work; terminal mode
settlement removes the owner record and journal together.
The browser installs a raw listener synchronously when `oai-events` is created,
before any asynchronous negotiation. Its activation FIFO excludes audio deltas,
rejects malformed or over-1-MiB events, and is hard-bounded to 256 entries and
16 MiB; crossing either bound aborts that generation instead of dropping and
continuing. Negotiation plus channel-open has one abortable 20-second deadline
under the 30-second mode lease. Activation drains the early FIFO and swaps to
the direct bridge listener synchronously, with no await gap or duplicate.

Microphone and audible output are separate truthful states. Permission denial,
missing device, acquisition failure, and an ended track have deterministic
non-secret codes; a lost track is reacquired before recovery can claim input is
healthy. Remote playback never disables or serializes microphone input, so
native full-duplex GPT-Live barge-in remains provider-controlled. If browser
autoplay rejects `audio.play()`, the existing connection remains live but the UI
announces audible output as blocked and offers a user-gesture retry; retrying
playback neither begins another mode nor negotiates another provider call.
Diagnostics distinguish permission, device, autoplay, negotiation, rotation,
reconnect, lost-owner, and terminal-stop transitions without SDP, credentials,
audio, or transcript bodies.

Deployment-funded live voice (hosted Azure GPT Live and the Opengeni-managed
AI Gateway models) is credit-gated and time-metered; connected Codex, SuperGrok,
and a workspace's own Gateway key are paid by the workspace and are not.
`packages/core/src/domain/realtime-voice-billing.ts` owns it. While credit
billing is active (`OPENGENI_BILLING_MODE=stripe` or
`OPENGENI_USAGE_LIMITS_MODE=managed`) such a model is offered and startable only
when configured, priced (`OPENGENI_AZURE_LIVE_PRICING_JSON`,
`OPENGENI_AI_GATEWAY_REALTIME_PRICING_JSON`, `OPENGENI_OPENAI_LIVE_PRICING_JSON`),
and the account has spendable
credits. Begin and every provider connection mint run the same admission and
refusal codes as voice input (`insufficient_credits`, `allowance_exhausted`,
`monthly_model_cost_limit`); an unpriced or unconfigured model is
`realtime_voice_unavailable`. Metering uses only server-observed time: each
issued connection is billed per started minute from its claim until it closed,
bounded by the owner's last heartbeat (an expired lease is never billed past
it) or the owner-proven end. Time in which connections of one call overlap
counts once: a connection claimed while an earlier one was still open adds only
the minutes that start after those already counted. So a replacement that is
dropped costs nothing and a switch starts no extra minute, while a connection
claimed after the earlier one closed counts its own minutes. This follows the
stored claim and close times, never what the client reports. Each (connection, minute) is one idempotent
`model.cost` receipt plus one post-use debit, so Insights shows it. Settlement
runs at mint, every heartbeat, and end. When the balance is no longer positive
at a heartbeat, the server stops extending the lease and returns a `stop`
instruction; the browser drains final speech and ends the call, and an ignoring
client lapses within the remaining lease. A balance may end at most about one
minute negative. The server cannot cut the provider media itself: a client that
stops heartbeating keeps its provider connection open unbilled until the
provider's own session limit.

Without credit billing nothing is charged: no credit check, receipt or debit.
The same started minutes of a priced deployment-funded model instead count
toward usage allowances that count unbilled usage (`unbilledUsage:
"list_price"`, or the organization's rule for a Personal workspace), for the
workspace and the call's owner, at the configured price without margin and
with the video uplift. Settlement stores each connection's list price so far
(`session_realtime_connections.unbilled_cost_usd_micros`), which only grows; a
trigger counts the growth, so overlapping or repeated settlements count a
minute once. A used-up allowance refuses begin and every connection mint with
`allowance_exhausted` and stops a running call at its next heartbeat. A model
without a configured price is offered but never counted, refused or stopped.

What the provider bills is kept apart, with or without credit billing: every
started minute of every connection at list price, overlaps included, in
`session_realtime_connections.provider_cost_usd_micros`. Nothing is charged or
counted from it. An owner that drops a negotiated replacement releases it
(`POST …/connections/:connectionId/release`), which closes that connection at
once; the connection in use is never closed this way. If the release is lost,
the caller still pays nothing for it, and it stays open in the record until the
next claim or the end of the call.

Live video is the one client-reported input. On a model that takes video, the
heartbeat carries `videoActive`; the server stamps when it first heard video
on and off (`video_intervals` on the connection) and adds one idempotent video
uplift receipt (`voice.realtime_video:<connection>:<minute>`, the configured
`videoMicrosPerMinute` minus the voice price) for each started minute that
overlaps an interval. A client that hides its video avoids only the uplift,
never the voice minute. See `docs/design/realtime-model-capabilities.md`.

Codex persists provider `turn.done` events as complete role-bearing turns;
its live transcript deltas remain non-authoritative. Azure GPT Live instead
provides timed transcript fragments. Its adapter preserves their observed order
as `transcript.segment` entries tagged `provider_fragments` and
`application_segment`, without inventing finalized provider turns. The adapter
drains through `session.closed` (or transport close), then persists received
fragments before replacement startup history is read or the mode ends. A close
timeout stays uncertain and retryable. Old provider-session delegation IDs become
general context on the replacement; durable task identity remains unchanged. Each `delegation.created` carries the bounded finalized
dialogue since the previous delegation and records its transcript fence. When
voice ends, the browser first seals and durably drains every already-parsed V3
event. The same end transaction then selects only finalized transcript after the
latest delegation fence, excludes a late user `turn.done` already represented by
that delegation, renders a bounded Codex-style XML tail, and submits it through
the canonical ordinary `Steer` path. The associated
`session_realtime_context_projections` row is idempotency/audit provenance for
that durable tail turn; workers perform no hidden next-turn injection. An empty
tail, or one with no finalized user transcript (assistant-only voice chatter), creates no turn. The tail's instruction says its assistant lines are what the
voice already said aloud: the agent continues any work underway, handles only
what the voice left undone (a request it said it would pass on, a question it
left open) and never answers again what the voice answered. When nothing was
underway and nothing is left, the agent ends with `NO_REPLY`, so the chat shows
only the hand-off notice while the call stays in the agent's history. A later voice call receives both bounded durable session
history and bounded prior finalized voice turns as inert, role-labeled startup
context with an explicit silence instruction. Startup history is conversation
only: the user's own words and the assistant's replies from the live
(post-compaction) history. The compaction checkpoint summary and the agent's
developer context items (governance, Skill catalog, filesystem, instruction
diffs, final-reply nudges) never reach the voice, and the voice instructions say
any status, plan, result or approval in that history may be out of date and is
never the current state. That chat reaches the voice as one developer item, a
role-labeled transcript, never as user and assistant items: a voice provider
treats a user item as speech it may act on, and Codex Live relayed the chat's
newest typed request to the agent seconds into a call as if the person had
just said it. The newest messages that fit the startup budget win.

The bridge admits a delegation at once when the person was already heard on
that provider connection: a non-empty user or streaming input transcript, or
the provider's voice activity detection (`input_audio.speech_started`, which
the WebSocket adapter forwards; Codex Live sends none). A new connection
starts from earlier conversation only, so a delegation that arrives before
that is held. It is admitted only when a later transcript of the person's
words covers it: the same words ignoring case and punctuation, the request
within the person's words, or at least half of it already transcribed while
they speak. Voice activity after the delegation, or unrelated words such as
"hello?", never admit it, since they cannot have caused it. After three
seconds without a covering transcript, or when the connection is sealed, it
starts no turn: the snapshot counts it (`unheardDelegationRefusals`,
`lastIgnoredEventType` `delegation.created.unheard`), and the voice gets a
commentary note that nothing was handed over and to ask the person to say it
again if they did just ask for something. This is a guard, not a guarantee:
a held request the person really made and whose transcript never covers it is
refused, and the voice asks again. A rotation waits while a delegation is
held. Canonical:
`packages/sdk/src/codex-realtime-v3.ts`,
`packages/db/src/session-realtime-context.ts`, and
`apps/api/src/session-realtime-context.ts`.

A provider `delegation.created` uses the same execution path as a human change
of direction. After exact owner, active connection epoch, and provider-start
proof, one transaction ledgers the call and invokes canonical prompt `Steer` on
that same session with a service initiator and immutable realtime provenance.
Idle work queues normally; active work is superseded/interrupted; queued work is
reordered by the existing Steer semantics. The call row links one-to-one to the
turn for terminal result/error projection. Invalid calls receive a deterministic
outbound error; transient admission failure rolls call and Steer back together.
A delegation that repeats the conversation's latest delegation is not a new
request: when that delegation's turn is still working, the relayed
`inputTranscript` is byte-identical, the model context is the turn's own and no
user transcript arrived between them (one a delegation already covers does not
count), the call admits no Steer and creates no turn. The running turn's link
moves to this newest call, so its progress and result answer the latest
provider handoff, as a provider routes a handoff's output. Otherwise each
repeat would supersede the work it repeats before it could answer.
No separate realtime worker-claim exception or voice-only turn semantics exist.
Completion, failure, and cancellation atomically append one turn-linked
`delegation_result` or deterministic `error` while that exact realtime
delegation remains active. Steer is session continuation: realtime receives the
accepted direction and later agent stream through session context, with no
synthetic stopped/error message. Progress uses commentary
`delegation.context.append`; completion uses speakable
`delegation.context.append`. Work that predated voice, was sent by the
human composer, or belongs to a prior voice call instead follows the active
session-wide route: commentary progress and speakable terminal output use
`session.context.append`. A completed turn's answer is its `output`, else the
`reply` `turn.completed` recorded, else the verbatim `reply` of the
`wait_for_input` call that ended it. That last one reaches only the voice, so
a turn no person's message started (for example one that placed an agent call
and waited with its brief as the reply) is heard, while `turn.completed` still
records `reply` only for a turn that answers a person's message.
Pending `agent_message` and `child_terminal_result` updates, which wait for the
session agent while voice holds its turns, reach the voice without a channel in
a typed `<session_agent_inbox>` envelope: input for the agent, never the
voice's own status or result to say. Accepted human Send/Steer is mirrored once through
that same session-wide route without a channel, in a typed envelope saying it
was already accepted by execution; voice therefore understands the change but
does not delegate it again. The browser durably ACKs receipt of each row from
Opengeni.

Work that cannot run produces no progress or result, so each ledger sync also
compares the session's present wait (a capacity wait or an admission block) with
the last wait notice in the call's own ledger and appends a notice only when
they differ: waiting with its reason and any known reset, then running again,
replaced or ended. This covers a wait that began before the call, and every
voice provider. An unchanged wait is not repeated. A changed reset time is
restated once without a speakable channel, and so is the wait on a replacement
connection whose predecessor already took the notice. "Running again" waits
until the turn has run for a few seconds, so a release that falls straight back
says nothing. A turn that then waits for the person's answer or approval ends
the wait without a notice, because the voice hears that request itself. While
the chat, a parent chat or the workspace is paused, held work is told as paused,
without a reset time, and nothing is told as running. Waits for a personal machine's owner and transient provider
retries are not told. Canonical: `packages/db/src/session-realtime-work-wait.ts`.

A chat whose agent lacks the `privacyFacts` capability may not have its model
or provider named, so there the voice gets a neutral wording: the work waits,
any known reset, and whether it continues by itself or needs someone who
manages the app. Refusals and the error of a delegated turn that failed or was
cancelled follow the same rule, and causes that read the same
count as one wait. The choice and every text live in
`packages/db/src/session-realtime-work-wording.ts`. Notices have numbered
operation ids, so a sync finds the last one by index and never reads the ledger.

GPT-Live, on OpenAI and Azure, answers each append with `.appended` or an
error. A refused append is sent again, three times in all, and later ones wait
for that retry. While the session is on standby (`session.paused`) appends wait
for `session.resumed`. A row counts as delivered five seconds after the
provider was seen to have accepted all of it; a row refused for good or still
open when the connection ends reaches the next one. An append neither accepted
nor refused for 30 seconds counts as accepted, unless an error that names no
append came meanwhile. That time only runs once the session has shown that its
timeline runs, since it can start on standby and answers nothing until the
first wake. Azure names the append only in errors, so its
acknowledgments are matched in order. What the voice says aloud also waits while
the person speaks, because the model starts on it at once: until their words
(`session.input_transcript.delta`) have stopped for 1.5 seconds, or for at most
fifteen seconds. Later appends wait behind it, so the order holds. It counts as
undelivered meanwhile, and a session about to be replaced leaves it to the next.
Canonical: `packages/sdk/src/gpt-live-context-outbox.ts`.

Pinned V3 exposes no provider receipt for either append event, so
the bridge records provider delivery (`providerAckedAt`) itself: a row fully
handed to an open event channel counts as delivered once that connection
stayed healthy (channel open, nothing buffered, transport reporting connected)
for five seconds after the send. The record rides the next ledger sync with the
receipt ACK, and a planned rotation flushes it before the replacement is
claimed. Connection claims and later syncs select only rows without that
record, so a replacement provider conversation is never sent what an earlier
connection of the mode delivered; its startup context (session history and the
recent voice transcript) already carries that. A row sent into a connection
that fails within the confirmation window, a partially sent row, or a delivery
the browser could not record before the connection ended stays unrecorded and
reaches the next connection once, so delivery remains at-least-once across
connection loss. A live bridge also suppresses repeat sends within its own
generation. Stale connection identities cannot advance either ACK. No child
session, fork, handoff framework,
or after-commit admission loop exists.

Every accepted turn also carries one immutable `TurnInitiator`. Human/API
Send and Steer capture the authenticated subject that accepted the command;
schedules, goal continuation, compaction, and coalesced internal batches use
explicit service principals. An Agent Steer remains the causal initiator when
authority-neutral ordinary machine notices coalesce into its inference; those
notices cannot erase the steering subject merely because they arrived in the
same batch. Producer lineage retains each exact causal turn. Ordinary same-human
agent messages and child results use the receiving request context described
below; commands, goals and explicit-source lanes retain their frozen receipt
checks. Unresolved origins keep exact-turn isolation; Agent Steer
keeps its exact caller attempt. A malformed historical authority-bearing update also receives an
isolated claim instead of borrowing a coalesced principal; Agent Steer lineage
is complete only when the caller session, turn, attempt, and execution
generation all validate. The session creator is stored separately and is
copied only when idempotently repairing that same create command's first turn.
Queue move/edit/resubmit preserves the original initiator, while Steer creates a
new turn with the steering actor. Agent-created work inherits the frozen
initiator through the worker-signed calling-turn reference and appends bounded
provenance. Approval, structured-human-input response, recovery, and retry
reuse the existing row and therefore cannot change authority. Legacy rows use
`{ kind: "service", subjectId: "unattributed-legacy" }`, which host credential
ports must reject rather than infer from another identity.

An embedding host may separate authorization from causal service provenance by
signing a service-only initiator into its delegated grant. The ordinary grant
subject and permissions still authorize the command; the asserted service is
only the immutable initiator of the newly created work. It cannot assert a
human subject or override a worker-signed exact agent attempt.

Connection ownership is a different axis. Capability setup defaults to a
workspace-owned OAuth/API-key connection, available under normal workspace
authorization; **Connect only for me** explicitly creates a subject-owned row.
A turn can execute a personal row only when it carries an exact immutable
`McpPersonalConnectionDelegation` containing the selected MCP server, connection,
owner, provider, and kind. Those private identifiers never enter public queue,
turn, or task payloads: the disclosure there is only `{serverId,
providerDomain}`.

Direct session creation, Send, and Steer freeze the authenticated subject's
currently selected active personal rows. Queue editing preserves that snapshot.
Agent Message and Agent Steer copy the calling turn's snapshot through the
worker-signed exact turn reference. A child session stores immutable
`parent_turn_id` and copies that spawning turn, rather than consulting whichever
turn is latest later. Approval, structured input, capacity recovery, and worker
recovery remain the same logical turn and therefore retain the same snapshot.
No path infers personal authority from the session creator, current user,
service initiator, latest connection, latest queue head, or an unrelated newer
turn.

That same exact calling-turn boundary supplies an agent-spawned child's omitted
model and reasoning effort. Explicit child values may override them. A
Codex-subscription manager therefore keeps its external billing path for workers
by default instead of falling back to the deployment's Opengeni-credit model.
Omitted latency mode instead defaults to `standard` for every fresh session;
`fast` and `priority` require an explicit, model-supported selection. The initial
policy records this default as `deployment`, not `continuation`. Keyed replay
preserves the originally accepted session and turn settings. Subsequent agent
messages do not copy the sender's latency; follow-up admission retains the
recipient's own defaults.

Session detail reads expose `dispatchWait` for active-control queued sessions
without an active turn. It projects the existing workflow-wake ledger's pending
revision, attempt count, retry time and last error; it is not an execution
receipt. Acknowledged or unavailable delivery evidence never implies running.
The visible queued session refreshes this non-event evidence while waiting.
Sidebar queued/capacity counts use a clock and remain distinct from working
counts; deliberate session waits retain their reason and recheck presentation.

The prompt queue is not worker backlog. `session_turns.status = 'queued'` means
the worker has not claimed the physical row; it does not decide whether the user
sees a queued prompt. Immutable `session_turns.prompt_routing` records that
admission decision: `accepted_for_execution` and `accepted_for_steering` stay in
chat, while only `queued_for_execution` appears in the prompt queue. Null remains
a conservative visible-queue fallback for rolling/legacy writers. New durable
`user.message` and `turn.queued` events repeat the same routing fact so live
streaming and reload reconstruction cannot briefly place a prompt on the wrong
surface. In particular,
human prompts preserved behind paused session/workspace gates are intentionally
ineligible and do not schedule an activity. Fleet pressure comes from Temporal's
dedicated `runAgentTurn` activity queue (`approximateBacklogCount` and oldest
backlog age), together with the turn workers' used/memory-safe slots. Each turn
worker must obtain a cgroup-aware slot before polling. Admission is capped at the
measured density of 16 and reserves a hard 100 MiB per turn plus 512 MiB of
runtime/native headroom; a finite container that cannot safely admit one turn
does not start. The invariant is checked both before and after Temporal's native
worker construction, and live retained-memory growth contracts new slot
availability. Before decoding model-facing JSONB, PostgreSQL rejects a complete
active transcript above any of four materialization limits: 15 MiB UTF-8 JSON,
8,192 rows, 131,072 decoded JSON nodes, or 65,536 object properties. It never
silently trims conversation truth for inference: proactive compaction runs when
stored history reaches 60% of any of these limits, and a history already over
them is only read as a bounded, payload-elided view for checkpointing (see
[`context-compaction.md`](context-compaction.md)). Pause stores only the open-suffix sentinel; the
approval/run-state serving envelope still rejects leftover SDK heaps above 3 MiB,
65,536 nodes, or 32,768 properties so they cannot enter a serving worker. A missing or malformed Temporal task-queue stats
object is a failed read and makes the capacity sample stale; it is never
normalized into a fresh zero backlog. The release target remains at most
50 MiB incremental RSS per active turn. A production read-only forensic
fingerprint over 3,823 sessions exited 137 inside a 1 GiB serving API pod; heavy
forensics and density profiling therefore run only in a bounded non-serving
execution class and never in API or turn-worker serving pods. See
[`deployment.md`](deployment.md) for the reproducible density harness.

Compact agent discovery keeps that queue boundary intact. `queuedPromptCount`
reports waiting human/API work, while `sessions_list` `includeLastMessage` and
the MCP `session_events` monitoring read omit a human/API `user.message` whose
accepted turn was never claimed, so an orchestrator cannot mistake a waiting or
pre-claim-terminal prompt (deleted, edited, cancelled) for processed
conversation. The predicate is `session_turns.started_at IS NULL`: every claim
path stamps `started_at` in the transaction that moves the turn to `running`
and nothing clears it, so it cannot drift with the status vocabulary. Once the
turn is claimed the exact stored row appears at its original sequence. Two
consequences follow: an admission-rejected human/API turn (never claimed,
settled `failed`) keeps its prompt hidden from agent monitoring while its
`turn.failed` stays visible, and a turn that the removed worker-death
preemption requeue (`requeuePreemptedTurn`, Jun 12 - Jul 14 2026) reset to
`started_at IS NULL` and that was cancelled before any re-claim stays hidden
there too. The probe is served by the partial index
`session_turns_unclaimed_prompt_trigger_idx` (migration 0322). The
filter is agent-monitoring only: REST event pages (which the browser composer
uses to reconcile an outcome-unknown Send by `clientEventId`), SSE, and forensic
reads stay byte-identical, and stored events are never rewritten.

Related-work search is another compact projection over this same durable state,
not a new run-lifecycle input. It searches semantic titles, active goals, and
bounded typed work claims only after ordinary authorization/host narrowing; it
never searches opening prompts or makes a claim control the turn, goal, queue,
or worker. Terminal goal/session lifecycle settles active claim evidence while
Pause and recovery preserve it. See
[`work-discovery.md`](work-discovery.md) for the complete authority, ranking,
mutation, and rollout contract.

Synthesized goal continuations inherit the model and reasoning effort from the
newest turn with a durable `turn.started` event. The session default is used
only when no turn has actually started. This keeps routing and billing
ownership aligned after an explicit per-turn switch and excludes turns rejected
during admission, whose `started_at` claim timestamp alone is not proof that
their policy ran. The continuation records the exact latest finished
`causalTurnId` and copies that turn's personal delegation snapshot when it is
materialized; a later unrelated human turn cannot mutate the frozen update.
Spawned-child terminal results retain the spawning parent-turn snapshot in the
outbox and enter the parent's bounded typed internal-update batch without
injecting a synthetic `user.message` or a human queue row. Ordinary internal
updates coalesce only when their personal delegation snapshots match; Agent
Steer remains the authoritative initiator and delegation source when compatible
notices join it. Claim persists the exact deterministic batch and authority in
`session_history_items`/the claimed turn before inference and links every member
to that row. Recovery reuses it; later reconciliation never filters it from
model memory.

Immediately after claim, the exact owning attempt installs or reads the
logical turn's accepted execution policy before credit admission, credential
allocation, compaction, or provider work. That value-free metadata policy
freezes the public product model id, provider id, upstream deployment id, credential-source
class, billing attribution, wire API, and definition version. The public id is
not necessarily the provider request id: `codex/gpt-5.6-sol`, for example,
routes upstream as `gpt-5.6-sol`. Billing and Codex allocator eligibility are
derived from the explicit accepted attribution, never from a model prefix or a
mutable active-credential snapshot; malformed present metadata fails closed.
If operational database access fails after the atomic attempt claim but before
turn-start completion, the activity exports only the exact turn, trigger,
generation, and safe database failure class. The workflow's unbounded-retry
DB-only control lane revalidates that identity, closes the same attempt as
recovering, and backs off before a replacement claim; it never converts the
claimed inference into a terminal failure or a new prompt.
The same database-owned transition covers a lost claim commit response: if the
activity reports retryable pre-claim failure but the control lane finds its
exact active attempt, that durable attempt wins and is recovered.

During a rolling deploy a newer control worker or API can accept work whose
durable data (for example a scheduled run's accepted execution snapshot) names
a tool, union member, literal or strict-object key that an older turn worker's
contracts do not know yet. Its parse failure is `contract_skew`, not a claim
invariant: the activity reports it as retryable, the workflow re-peeks on the
unclaimed-attempt backoff so a worker that can read the data claims it, and no
terminal failure or owner notice is written. Consecutive skew longer than
`PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS` (30 minutes of workflow time) is
recorded as a permanent `contract_skew` failure. Only Zod issues a newer value
produces (`invalid_value`, `unrecognized_keys`, a discriminated union's unknown
discriminator) qualify; a wrong type or missing field stays `claim_invariant`.
Permanent pre-claim failures carry `errorClass`, the underlying error's class
name (never its message), in the wire detail and the `pre_claim_failure`
status event's `admissionFailure`, and the turn worker logs every pre-claim
classification.

A claim that fails for good while it admits one pending update names that
update (`refusedSystemUpdate` in `packages/db/src/sessions/update-refusal.ts`).
The failure transition then drops only that update: it becomes `failed`, a
`system.update.cancelled{reason: "admission_refused"}` event records its kind,
source and error class, the worker logs a warning and counts it in
`opengeni_worker_refused_system_updates_total`, and the workflow claims again.
The other updates and any queued message run as if the refused one had never
been there; the model is not told about it. The timeline shows what was refused
and links a child result to its chat. With nothing else to run the chat goes
idle and, if it is a child, reports to its parent once: with the answer it had
finished and not reported yet, or otherwise as failed. A refused goal
continuation fails the chat instead, because the goal would otherwise produce
the same refusal again.

A turn that already runs can meet one such update too: an agent's message or
Steer whose sender has left the workspace since. There is no claim to repeat,
so the running turn drops it, event included, in the transaction that takes in
the other updates, and goes on. The outcome, log line and count are the same.

Only a failure that is final for that update drops it. Database failures and
anything the claim cannot attribute never name one. That includes every
comparison with the receiving chat's own data and everything the authority check
throws, which also reads the chat, its settings and its connections; that
check's own refusals are returned, not thrown. Contract skew keeps its retries
first: the update is dropped only once the window above has passed.

When no update is named, the chat fails and every update stays pending. They are
then held (`admission_failure` in `packages/db/src/session-input-hold.ts`):
nothing that was pending at the failure, an Agent Steer included, starts a claim
by itself or keeps a queued message waiting. A person's message, or one attempt
for each newer machine input, starts a turn, and the held updates follow as
usual. The claim and the settlement of a failed claim choose the Steer in one
place (`runnableAgentSteerUpdateIdTx`), by the same hold as the peek: if they
disagreed, the workflow would claim again and again.

During an executing turn, own-client PostgreSQL connection outages use only
`CONNECTION_CLOSED`, `CONNECTION_DESTROYED`, `CONNECTION_ENDED`, `ECONNREFUSED`,
`ECONNRESET`, `CONNECT_TIMEOUT`, or SQLSTATE `57P01`–`57P03`/`08xxx` through an
actual ORM, typed persistence or own transaction boundary, never a driver name
alone. RLS transaction admission/settlement preserves raw driver provenance;
application callback errors remain unbranded, and rollback failures retain the
callback's no-replay evidence. The postgres.js patch rejects late writes from
a physically closed reserved connection as `CONNECTION_CLOSED`, fences stale
transaction/reservation callbacks after pool reuse, clears unsent bytes and the
rejected active query on close, releases closed-connection drain obligations,
and preserves the existing Bun TLS drainage. It never replays a
transaction whose commit acknowledgement was lost.
These closed outage classes use the same
exact-attempt DB-only recovery lane, including SDK function-tool `.error` and
mandatory-history wrappers. The activity exits without `turn.failed`, without
retrying a possibly committed delta/tool-ledger write, and without manufacturing
writer settlement. Cleanup and the durable physical/inference gates still hold
successors; once connectivity returns, recovery preserves the accepted turn,
trigger and frozen authority with bounded, signal-interruptible backoff. Query
text, generic provider socket errors, permanent DB rejections and unknown tool
outcomes do not grant this recovery authority.
Transport evidence belongs to its trusted DB source subtree, never an unrelated
aggregate sibling. All permanent/uncertain DB and no-replay evidence vetoes
regardless of sibling order. Duplicate references/cycles consume no extra node
budget; an incomplete or overflowed cause graph grants no recovery authority.
A deadlock or serialization victim (SQLSTATE `40P01`/`40001`) raised through
the same own ORM/typed persistence boundary enters the same lane. PostgreSQL
aborted that whole transaction, so unlike a lost connection nothing it wrote
committed; an escaped rollback therefore no longer keeps a running turn
terminal, and it is never a reason to replay a tool. Hot per-call writers
(pending tool-call results and model-history appends) first retry their own
exactly idempotent transaction on these SQLSTATEs; connector-ledger
transactions take the canonical event-write prefix and retry the same way.

Versioned control observers distinguish unavailable session reads from idle
business state. An absent observer read alone is not deletion evidence. Behind
`session-close-deleted-v1`, a separate control lookup verifies the workspace's
account and a subject-free worker RLS scope before proving session absence;
an absent workspace also proves deletion. Wrong-account or actor-filtered reads
stay unavailable, and database failures retry. A proven deletion closes the
workflow without idle settlement, goal continuation, or parent notification.
Old histories retain the unavailable result and timer command order until a live
cycle records the patch. Idle/failure, dispatch recovery, input-wait settlement,
interruption/quiescence and goal-continuation retries also re-prove deletion
after a failed lookup and return harmlessly if deletion won the race. Session
tree deletion is quiescence-gated database deletion, not Temporal termination;
the control observer provides closure without a cross-system delete transaction.
An unavailable
observer retains a signal-interruptible 30-second control wait because restoring
visibility is not guaranteed to produce a wake. The wake outbox retains its
revision with `session_unavailable` and its existing bounded retry schedule.
Restoring visibility never undoes an authoritative Pause or cancellation.

A running turn with an exact live attempt is an `attempt-owned` observation,
not another dispatch. The control activity inspects the exact Temporal
workflow/run/activity and re-reads the turn/attempt/generation afterward.
Pending, settled, or unavailable inspector results never revoke that writer or
admit a successor: a settled Temporal activity alone is not physical-writer
quiescence proof. The workflow waits for a signal or its bounded control timer;
normal history rollover preserves the observer. Recovery of an orphaned live
owner remains a separate exact-proof lifecycle operation, not an age-based
fallback or a reuse of the closed-attempt quiescence reconciler.

The `session-settled-owner-recovery-v1` workflow patch schedules that separate
`reconcileSettledSessionAttempt` control operation only on an explicitly settled
owner observation. It re-inspects the **stored original** Temporal run/activity,
including after continue-as-new. Missing, pending or unknown inspection holds;
the generic observer still never mutates an owner. Under canonical control,
workspace, ordered child/parent session, exact turn and attempt locks, recovery
revalidates account/workspace/session/turn/attempt/generation and all Temporal
identities, current-owner pointers, effective control/lifecycle/Pause, pending
interruptions, and **both** physical and inference writer predicates. Only
authenticated settlement plus zero writers can close this exact owner, record
the ordinary attempt quiescence receipt, preserve the same turn/trigger/frozen
authority, and consume the existing bounded worker-loss budget. It invents no
provider exit or timeout and never replays an unknown operation. Recovery and
the durable workflow wake commit atomically, including the legacy exact-timeout
path; stale ACKs and successor claims cannot erase newer wake debt. Pre-patch
histories retain their observer timer/command order for deterministic replay.

A permanent admission failure with no claimed turn records the supplied failure
message and, when available, its classified admission cause on the durable
`session.status.changed` event. The absence of a `turn.failed` event must not
discard those diagnostics. Older events remain unchanged; missing historical
details cannot be reconstructed from the failure code alone.

SuperGrok/xAI connected-subscription work separately freezes an identifier-free
`workspace | user` provider-account authority snapshot. Workspace is the
default shared pool. User scope is explicit/private and remains bound to the
exact initiating human. Send, Steer, edits, children, goal continuations,
schedules, compaction, and internal updates copy only their exact causal
snapshot; runtime never substitutes the session creator, current browser user,
worker identity, or another member's account. See
[`supergrok-subscription.md`](supergrok-subscription.md).

Ordinary same-human agent messages and child lifecycle results are informational:
when the receiving chat has a started request context, that context owns the
turn's accepted accounts and provider selections. Sender tool/account choices do
not narrow or widen it. The server advances `sessions.execution_context_turn_id`
only on the first durable `turn.started` for accepted user/API work, including a
child's initial request. Queue admission, refused startup, recovery, schedules,
compaction and informational follow-ups do not move it. Execution-authority
revocation clears it; an audience-only private-to-shared change preserves it.
A new queued human request uses its own accepted context for joined input.

Different humans, genuine service inputs and external-linked/developer-setup
restrictions keep the explicit source lane. Missing historical context falls
back to that lane without guessing the creator's or current default accounts.
Steer retains exact-caller isolation; an authoritative human Steer can carry its
older same-human agent Steer as context. Replacement instructions render last.
The immutable receiving-context reference on a new informational turn is checked
by SQL against its delivered inputs and the locked session pointer. Personal
connection receipts preserve their accepted generations; physical credential
use still checks live revocation. Known selected-tool differences produce a
factual model-memory note, with no execution or ordinary timeline effect.
See [durable agent inputs](durable-agent-inputs.md).

The same accepted logical-turn boundary governs prompt policy and structured
preferences. After claim, the owning attempt installs immutable instruction-
policy and preference-descriptor snapshots reconstructed from lifecycle events
as of the turn's immutable `created_at`, not from mutable heads at claim time.
Once a preference snapshot exists, later attempts of that same turn copy its
exact immutable descriptors rather than re-rendering historical state. This
preserves accepted receipts across permanent Skill removal and renderer changes,
without restoring removed content or relaxing live attempt authority.
Service-only turns have no human preference scope and skip the preference
snapshot capability entirely; service continuations carrying a frozen causal
human and legacy subject turns still snapshot that human's applicable entries.
The session's normalized policy role is independent of workspace membership and
memory roles. The bounded, update-immutable
`session_turns.initiating_human_subject_id` is the accepted turn's causal-human
selector, not a standalone grant or a way for a service to impersonate that
human. Named human-bound capabilities may consume it only with their own exact
fences. The generic workspace-artifact mutation family (create, publish,
rollback, archive, and restore) does not consume it: the request carries
worker-signed exact attempt claims, and PostgreSQL revalidates their
session/turn/attempt/execution generation, current live turn and attempt,
selected artifact mutation tool, `artifacts:publish`, and absence of a pending
interruption. Pure service work (an owner-less scheduled run) passes the same
fences and gets workspace-shared artifacts with no Only me owner. Direct human
artifact API requests instead authorize from their ordinary authenticated access
grant. Within governance, service-initiated goal continuations and compactions
use the frozen causal human as the personal-preference subject while retaining
their service initiator; pure service work has no personal-preference scope.
Runtime composition is deterministic: core safety, durable session
instructions, tool/repository/skill substrate, and memory form the system
prompt. The rendered governance (organization/workspace/user preference
descriptors plus organization/global, workspace, and role policy) is not part
of the system prompt: it differs by initiator and changes between turns, so it
is a durable developer history item written before the first turn that sees a
new value, frozen for every attempt of that turn, and replaced by appending a
newer item (see `docs/context-compaction.md`, "Prompt-cache stability").
Optional application `modelContext` is not part of
that prefix: claim stores it as a separate leading `input_text` part of the
exact chronological user message. Standard timeline rendering omits it, while
full audit data retains it. Documents and RAG evidence never become policy,
and full preference bodies require explicit retrieval. When no structured
governance applies, no governance item is written.

### Agent instructions

The system prompt these layers build is fixed for the session's prompt epoch
([prompt epochs](prompt-epochs.md)): later requests of the same live history
and model send the stored bytes. The session's own instructions
(`sessions.instructions`) follow the same channel pattern as agent edits: a
change since the epoch's system prompt is written once as an
`<opengeni_session_instructions>` developer item before the turn's first
input (`opengeniSessionInstructionsHistoryId` in the turn's metadata freezes
it for retries), and compaction drops these items so the next epoch's system
prompt carries the current text. The item is a line diff against the epoch's
instructions, or the full text when that is not larger. Skills whose content
version changed since the model was last told are named the same way in an
`<opengeni_skill_updates>` item (`opengeniSkillUpdatesHistoryId`). Every turn
kind, scheduled turns included, takes this path.

A chat started for an agent ([`agents.md`](agents.md)) may be bound to one of its
revisions: `sessions.agent_prompt_revision` names the `agent_revisions` row
whose Instructions are in the chat's system prompt. NULL is every other chat,
including chats whose agent text is already in `sessions.instructions`; they
get no agent layer and no agent history items, and their prompt bytes are
unchanged.

- **Layer.** The worker reads the bound revision once per attempt, in the
  session's workspace. The turn's first attempt records it in the turn's
  metadata (`opengeniAgentPromptRevision`) and later attempts reuse it, so
  every attempt of a turn builds the same system prompt even after an
  earlier attempt's compaction folded a newer revision. The agent and its
  revisions are read as the system, not as the turn's person: binding the
  chat to the agent is the authorization. An Only me agent's layer applies
  only while the chat is its owner's Only me chat; otherwise the chat runs as
  a plain chat. It is composed as the `agent_instructions` layer under a short
  preamble: they take precedence over default behavior and grant no
  additional authority. With an agent configuration it follows the Codemode
  and code-search directives and precedes Git bindings, Skills, governance,
  memory and session instructions.
  The legacy composer places it after those directives, or right after the
  persona when governance is rendered in the prompt. The layer ends the
  stable system-prompt prefix when only the shared persona and directives
  precede it, so with the deployment persona every chat of one agent shares a
  cached prefix.
- **Edits.** Before building the agent, the worker compares the agent's
  current revision with what the model already reads: the newest
  `<opengeni_agent_instructions>` developer item, or without one the system
  prompt. A different text is written once as a developer item before the
  turn's first input, and the turn's metadata
  (`opengeniAgentInstructionsHistoryId`) freezes it, so retries replay the
  same bytes and a turn that saw no item keeps seeing none. Unchanged
  Instructions (an older First message counts as part of them; see
  [agents](agents.md#one-text)), or a revision that changed only other
  fields, write nothing, and neither does an agent whose current
  revision row cannot be read.
- **Compaction.** Agent items are never retained. The newest revision the
  summarized history showed (developer items only) is folded into
  `sessions.agent_prompt_revision` in the compaction's own fenced
  transaction, only forward and only to a revision of the chat's own agent.
  A turn that continues after compaction re-adds the newest item when its
  system prompt shows a different revision. Standalone compaction requests
  use the same layer as the turn.
- **Deleted agent or missing revision.** The chat continues as a plain chat
  without the layer. If the agent row is gone and an earlier edit item
  exists, one item withdraws it. The turn never fails for this.
- **Claim gate (migration 1276).** A BEFORE INSERT trigger on
  `session_turn_attempts` refuses, with SQLSTATE 55000, an attempt for a chat
  with a non-NULL `agent_prompt_revision` unless the claim set
  `opengeni.agent_instructions_protocol_v1 = '1'`. The worker sets it
  transaction-locally around its own attempt registration only, like the
  filesystem discontinuity protocol. A worker build without this code
  therefore never runs an agent chat without its instructions. Its refused
  claim is not a failed chat: like other rejected claims (below), the accepted
  work is parked in `sessions.admission_block` with `requires_action` and
  `retryPolicy = explicit_recheck`, keeping queued turns and history, and a
  Resume or a new Send/Steer claims it again on a current worker. It is not
  retried automatically. Nothing sets `agent_prompt_revision` before this
  worker is deployed, so rolling deploys meet the gate only if an old worker
  is still serving when the first agent chat is created.

### Organization agents

A chat that runs an organization (Console) agent ([`agents.md`](agents.md))
records the version in `sessions.agent_version`, the version whose
Instructions are in its system prompt in `sessions.agent_prompt_version`, and
what its create changed in `sessions.agent_overrides`. `agent_prompt_revision`
stays NULL. Every other chat has NULL in all three and takes none of the steps
below.

- **Create.** Only a create whose `agent` names an organization agent (a key or
  id string, or an object with `ref`) runs the organization path; it becomes
  an ordinary create body (tool servers as session MCP servers with id = tool
  server key and no credentials; model and built-ins where the request is
  silent), so the rest of the create path is the same code.
- **Who may change what.** Saving an inline `config`, widening the agent's
  tool servers (tools it left off, less "Ask first") and replacing one of them
  through `mcpServers` need organization-level `agents:manage`
  (`authorizationHoldsOrganizationPermission`: an organization key in scope,
  or the owner or an admin); other callers may only narrow. Servers added
  under a new id pass the ordinary `mcp_servers:attach` check.
- **Worker chats.** A chat started by an organization agent chat inherits
  `agent_id`, `agent_version` and `agent_overrides`, and `agent_prompt_version`
  only when the version's `workers.shareInstructions` is on (NULL means no
  agent layer). Tools, approvals and per-chat logins come with the parent's MCP
  server snapshot as for every child chat.
- **Forks.** A fork copies `agent_id`, `agent_version`, `agent_prompt_version`
  and `agent_overrides` with the rest of the source row, and the agent's tool
  servers with its MCP servers, so it runs the same version with the same
  changes (`packages/db/test/session-fork-agent-parity-postgres.test.ts`).
- **Pinning.** The worker reads `agent_version` once per turn: the first
  attempt records it in the turn's metadata (`opengeniOrgAgentVersion`) and
  retries reuse it, with the prompt version in `opengeniAgentPromptRevision`.
  The layer is the same `agent_instructions` layer as a workspace agent's,
  read from the immutable version, so an archived agent keeps its text.
- **Logins.** For each MCP server whose id is one of the pinned version's tool
  server keys (and whose URL is the tool server's), a `per_user` server uses
  the workspace credential provider, then the stored login
  (`end_user_tool_credentials`) of the end user who started the turn (a turn
  another person started uses no stored login; only a turn no person started,
  such as an API key's or a schedule's, uses the chat's end user), then the
  chat's own headers, and never the shared key. An OAuth login expiring within
  five minutes is refreshed under a lease (`refresh_lease_until`, taken in a
  short transaction); the token request runs with no transaction open and the
  result is written only if the row is still the leased version. A failed
  refresh sets `refresh_failed_at`.
  `shared_key` servers use the organization's shared headers, `none` servers
  nothing. A server left without a login is dropped for the turn, named in the
  turn's unavailable-connector notice, and recorded as
  `session.tool_server.unavailable` (`missing_credentials` or
  `credentials_expired`).
- **Moves.** A publish with "move running chats" starts
  `orgAgentPublishMoveWorkflow` on the control queue. It reads chats in
  batches of 500 per workspace (the organization's managed workspaces except
  its Console test workspace, and the agent's access rows) and moves each in
  its own transaction under the session event lock: the agent's servers are
  materialized again for the new version, servers the chat added or replaced
  stay, the chat's recorded tool server changes are applied again (a change
  that only narrowed the old version is narrowed to the new one: its tools stay
  within the new version's and the new version's "Ask first" tools stay asked), per-chat
  headers stay while the URL is unchanged, the tool policy version is bumped
  (`session.tool_policy.updated`), `agent_version` is set and the overrides are
  compared again with the new version. `agent_prompt_version` is not changed:
  the next turn delivers the newer Instructions as a history item (as for an
  edited workspace agent) and compaction folds the version it showed into
  `agent_prompt_version`, never past `agent_version`. A chat with a running
  turn or waiting on a person is deferred, as is one whose move failed; the
  workflow scans again with backoff (30 seconds doubling to 10 minutes) for up
  to six hours, then counts what is left as failed and the publish as failed. A newer publish ends the move. Model, built-ins and
  other scalar settings are not moved.
- **Claim gate (migration 1505).** A BEFORE INSERT trigger on
  `session_turn_attempts` refuses, with SQLSTATE 55000, an attempt for a chat
  with a non-NULL `agent_version` unless the claim set
  `opengeni.org_agent_protocol_v1 = '1'`, which this worker sets around its
  own attempt registration. An older worker's refused claim parks the work as
  described for the agent-instructions gate above.

Turn acceptance freezes Agent learning policy in `agent_learning_snapshots`:
the owner layer, effective Knowledge/instruction/Skill modes, and the accepted
chat or scheduled-run context. Child work and replacement attempts reuse their
producer's accepted policy. Legacy `memoryEnabled` opt-outs are converted to the
Knowledge setting; the old setting cannot be changed after 0461.

Ordinary turn acceptance does not parse or publish chat attachments into Knowledge.
Original attachments keep their existing exact-turn resource lifecycle. Agents
explicitly select useful findings and retain supporting sources when needed.

Retained Knowledge is retrieval context. It is not ambient conversation memory
or behavioral authority. Explicit `view: "needs_review"` lets agents inspect and correct unapproved proposals without activating them. Normal search excludes pending revisions; source ACLs,
exact evidence revisions and scope checks apply before ranking. Review-first
saves return inactive receipts and let the turn continue. Mandatory instructions
and Skill descriptors retain their existing governance snapshots and prompt
composition; private company profile composition and root/child rules are unchanged.
See [`knowledge.md`](knowledge.md) for storage, migration and review.

Approval, capacity wait, worker recovery, and Pause/Resume create newer
attempts for the **same logical turn**, so they must replay the original policy
rather than resolve or overwrite it; they also keep the turn's governance
snapshots. Instruction policies and the organization profile are resolved when
the turn starts running, not when it was accepted: an attempt resolves them as
of the earliest snapshot an earlier attempt of the turn took, unless that
attempt only parked the turn for capacity (it sends no model request), and
otherwise as of its own snapshot time. A turn that waited in the queue or for
capacity therefore runs under governance activated while it waited, and a
change made while it runs reaches the next turn. A new user/API turn or a newly materialized goal, system,
child-result, scheduled, or compaction turn is a new logical turn and resolves
fresh execution and governance policy. Thus a per-turn model/provider switch
persists through recovery without accidentally becoming a permanent session
default, while later policy or preference changes affect only later accepted
turns.

**Runs have no default length limits, by design.** What the SDK calls "turns" are model
calls; `OPENGENI_AGENT_MAX_MODEL_CALLS_PER_TURN` exists but defaults to
effectively unbounded. There is no continuation cap and the agent activity's
Temporal timeout is measured in days, not hours. Opengeni is built for agents
that legitimately run for a very long time. Budget/admission policy and
explicit goal completion or pause bound execution; Opengeni does not infer
"no progress" from tool/event shape. Do not reintroduce default count- or
duration-based caps on legitimate run length; fix the pathology instead.
A turn whose tool calls all fail is such a pathology; see "Failing tool-call
loops" below. Any successful call resets that stop, so it never caps a working run.

Recoverable conditions preserve context instead of failing the session, so a
long run survives them. Retryable provider connectivity, 5xx failures, and typed
required-MCP connectivity failures resume the same accepted turn after a pacing
delay. Modal `TaskExecStart` recovery is safe only when read-only task/router
preparation or the client-side channel-readiness gate fails before issuing the
RPC. Both native Starts and the pinned Modal SDK enforce this boundary; SDK
manifest/setup, file/path helpers, and archive hydration/capture must not bypass
it. SDK provider/archive wrappers preserve the typed error cause. This also covers resolver
failure for no-port `task-*.w.modal.host` URLs without trusting DNS-shaped
server replies. After exact never-started reservation settlement, Opengeni
resumes the same accepted turn through bounded connectivity backoff, including
pre-model setup before `turn.started` eventing exists. The same durable five-replacement
budget applies. A sixth genuine pre-dispatch setup failure parks the same accepted
turn as nonfailed **recovering** with `sandboxSetupRecoveryExhausted`, an explicit
`not_started` outcome and unchanged count five. Existing `admission-blocked` work
peek and direct claim both refuse automatic replay; wakes, time, provider recovery
and lease changes never replenish the exhausted budget. This is separate from
unknown-dispatch containment and does not fabricate a model tool, capacity waiter
or human approval. An interrupted database checkpoint carries this exact fate
through the DB-only control recovery lane. Configuration-definition mismatch and
ordinary post-model provider exhaustion retain their existing failure behavior. Retained
or outcome-unknown routing errors veto recovery even if their causes look safe.
Generic `TaskExecStart` `UNAVAILABLE`, server-supplied DNS text, mixed failure
batches, message-only lookalikes, HTTP status metadata, and the exact
`FAILED_PRECONDITION: Modal Sandbox is shutting down` condition never authorize
automatic Start replay because pre-command safety is not proven. Ambiguous
model-facing native Starts instead return explicit outcome-unknown tool results,
keeping inference alive. Internal SDK setup retains the genuine original
invocation through the existing authenticated process/admission boundary. A
missing, conflicting, malformed or unreadable descriptor keeps its original
admission fenced without fabricating a process; unresolved cleanup cannot claim
writer quiescence. Read-only original-ID observation can adopt an invocation
while the original SDK helper frame is alive. If that helper unwinds with a
genuine unknown outcome, exact-attempt settlement records
`sandbox_command_start_outcome_unknown` as **recovering**, not failed or
completed, with a durable `sandboxSetupOutcomeUnknown` turn marker. Work peek
and direct claim both park it without a new setup attempt or synthetic model
tool call. This neither resets the existing five-recovery budget nor changes
the error into retry permission. A checkpoint database outage carries the same
marker through the exact-identity DB-only recovery lane. Normal Pause/Steer and
attempt-loss fences still win stale settlement; retained physical writers and
capture/quiescence proofs keep their independent lifecycle.
The existing blocked-admission wire kind also parks older workflow workers
during a rolling deployment; no synthetic physical admission is created.

Owned-box platform setup that fails only because the sandbox's machine agent
did not answer (offline, reconnecting, draining, timed out or replaced, as a
typed `SelfhostedControlError`) also recovers the same turn, as
`sandbox_command_start_unavailable` with the connectivity backoff and the
five-recovery budget; exhaustion fails the turn as before, without the Modal
parking above. Setup runs before any model-requested command reaches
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

Fresh progressive-disclosure attempts complete only session-marked eager MCP
connection and schema admission before inference, plus the first-party
`opengeni` server when it can list an authorized harness control tool (goal
lifecycle, `command_read`, `command_wait`, `wait_for_input`; only those exact
schemas become first-request visible). All other non-eager MCPs, strict or
optional, connect/list concurrently with the first provider request. A plain
terminal model response does not join that background work. Configured agents
decide router visibility from authorized pending server identities without
joining preparation. Once exposed, that router stays in the request tool prefix
even if background discovery returns no tools; an already-settled empty catalog
does not introduce a router. Preparation-independent
tools such as `skill_read` execute without joining it. Other local
function calls join the one exact preparation promise before Runner can
dispatch it, including always-visible base tools such as `exec_command` and
`write_stdin`; their stable first-request schemas remain eager, but their
execution does not bypass catalog persistence. An in-process model-tool server
is never bound to a provisional local-only catalog: its first invocation waits
for and uses the final environment containing every admitted local and MCP
definition, which is the same environment exposed to Codemode. Search
disclosure, deferred
invocation, Codemode activation, catalog persistence, and cleanup join that same
promise, so no partial catalog grants authority. An exact preparation failure is
therefore observed at the first tool-call boundary and the tool body never runs.
Approval/human-interaction resumes and editable-artifact turns retain the fully
prepared catalog path because their continuation depends on exact prior tool or
catalog identity.

Startup metadata reads overlap only within independent pairs. When Skills are
enabled, video policy and Skill descriptors load after native-link authorization;
disabled Skills skip those reads and bundled Skill files. An empty bundled Skill
selection reads no packaged files. Before agent construction, per-attempt recovery
instructions and the live video-policy read still run unconditionally. Each
required pair finishes before downstream catalog writes and each reader retains
its own RLS scope. Required-read failures prevent downstream preparation without
bypassing execution fences.

Two more reads of tool-context preparation start with that metadata, after
native-link authorization, instead of each waiting for the step before it: the
agents whose Can use rules apply to the chat, and whether the chat's history
holds a tool-search router. Neither reads anything the steps in between write.
The metadata join waits for both, so neither outlives a failed preparation. Each
is used, and its failure raised, where it was read before: the agent chain after
the title operation, and the router fact before the session's first-request
tools revision is recorded. An earlier step's failure therefore still wins, and
the events, their order and the prepared tools are unchanged.

The initiating human used for attribution is not started early. It is read under
the turn's cancellation wait, after the `tools` phase starts and before any tool
is prepared. Started with the metadata it could hold a pool connection that a
joined read is waiting for, and the join cannot be cancelled, so Stop would wait
behind it.

An explicitly empty effective first-party permission ceiling is zero delegated
authority. Before eager/deferred preparation, runtime omits only remote
Opengeni-delegated MCP matches; it neither signs an empty token nor pads the
grant. Empty broad tool selection is silent; requested first-party tools and
dedicated `files`/`docs` stay unavailable with the existing `insufficient_scope`
advisory. External-host, local-registration, connection-backed and
already-authorized native paths retain their independent authorization.

Codemode submission compares the caller's catalog digest with the exact active
catalog before creating its durable operation. A mismatch returns the stable
`codemode_catalog_stale` code; the client may then refresh once, re-resolve the
identity/path, and retry with the same operation id. It never performs that
recovery after an operation exists or after an ambiguous transport failure.

<a id="codemode-recovery"></a>
Once an exact operation has been admitted, a later deterministic wake failure
reconciles through that exact journal row; if the recovery read is unavailable,
the client returns a typed outcome-unknown error carrying the same operation id.
While an admitted operation remains queued or running, the client periodically
re-notifies the owning dispatcher with that same id. This does not replay the
tool: a live claim answers already-running, an expired pre-execution claim may
be reclaimed, and an expired post-execution claim settles outcome-unknown with
its visible `agent.toolCall.output` in the same PostgreSQL commit as the
terminal journal state.
Concurrent first submissions serialize on the caller-owned operation id and
converge to one creation plus one replay. Every journal writer (submit, claim,
execution start, and terminal settlement with its timeline output) takes the
canonical session prefix before it locks or updates the journal row; a
settlement that updated the row first deadlocked against the periodic
re-notify of the same id. Submit and claim retry `40P01`/`40001` around their
whole idempotent transaction; an exhausted victim is a typed retryable 503
(`details.code: DATABASE_CONTENTION`, outcome known), which the client
resubmits with the same id and bounded backoff. Client abort is observer-only; server
cancellation remains owned by the attempt/turn lifecycle.
Worker dispatch performs catalog, identity, approval, input-schema,
authorization, and argument-sensitive connector-policy prepare before writing
the execution-start marker. Block, unavailable policy, and rejected frozen
connector authority settle before the provider executor can run. Ask creates a
linked `waiting_for_approval` operation when the client acknowledges durable
approval support. Its compact handle exits client polling; the InputWaitYield
receipt fences the next model dispatch until the waiting row is durable. The
worker stores programmatic reviews separately from open SDK call identities,
then settles requires_action. Human decisions use the existing transactional
approval event and workflow wake. A resumed attempt checks the exact logical
turn, caller, tool schema/effect and account, and claims the stored arguments
without changing the original attempt/catalog provenance. Old attempt tokens
stay invalid. The current attempt can read the same-turn handle. Rejection or
stale semantics produce a terminal nonexecution receipt; a crossed execution
marker is never automatically replayed.
After the marker, the prepared gateway call performs durable connector begin at
the executor boundary and completes the same request as `completed`,
`not_executed`, or `uncertain`. Model MCP and Codemode use this same canonical
gateway lifecycle; the model SDK wrapper only projects Ask into the ordinary
human-approval interruption and carries the exact approved call id into a
host-only invocation context on resume. The gateway rejects a direct model call
to an `approval: human` entry when that context is absent or belongs to another
tool/subject. A client
`AbortSignal` is observer-only: it stops HTTP/polling waits but creates no server
cancellation authority. Attempt/turn interruption remains the sole cancellation
boundary and still drains or closes journaled work under the existing lifecycle.

Accepted reasoning-capable GPT-5-and-later models on direct OpenAI or Azure
Responses request provider-generated summaries with `reasoning.summary: auto`.
Their `response.reasoning_summary_text.delta` events use the existing fenced
`agent.reasoning.delta`, SSE and visible reasoning-preview path before final
message text when the provider emits them. Summary timing and presence are
provider-dependent; this does not expose private or encrypted reasoning or
promise a first-token deadline. Codex retains `detailed`; chat, unverified
compatible/proxy routes, nonreasoning and other model families retain their
existing settings. Effort, tools, instructions, history and admission do not
change, and no extra startup publication or await is introduced.

Retryable provider connectivity and 5xx failures, and an HTTP 408 with which the
provider says it timed out before answering (recorded with `timeoutClass:
"provider_request"` and `responseObserved: false`), recover the same accepted turn
after a durable 2 s, 5 s, 15 s, 30 s, then 60 s capped delay, indexed by that
turn's durable consecutive provider-recovery count rather than unrelated
execution attempts. A fenced current-attempt `agent.model.request` completion
atomically clears that durable count with its event; only after the commit does
the worker clear its in-memory copy. Failed requests and late/zombie completion
events cannot reset the streak. Successful inference between transient outages
therefore starts the next outage at the first backoff step instead of consuming
a lifetime budget for a long-running turn.

The provider boundary, not the worker, decides what kind of failure a model
request had. `classifyModelProviderFailure` in `@opengeni/runtime` returns one
closed class (`safety_refusal`, `context_overflow`, `rate_limited`,
`request_timeout`, `unavailable`, `unreachable`, `connection_lost` or
`rejected`) with the kind of evidence that decided it. A real HTTP status is
authoritative; wording is read only when no status survived, and only in the
formats that boundary owns (the OpenAI-compatible error body, the runtime
fetch's exact statusless messages and the SDK's opaque connection error), behind
fixture tests. The worker maps the class to its recovery policy and does not read
error text. MCP timeouts are recognized by the MCP boundary the same way.
OpenAI/Azure HTTP-200 Responses `response.failed` / `response.error` / `error`
terminals are intercepted before the SDK flattens their diagnostic. Closed
server-error and overload codes (including Azure's CamelCase service codes and
bare `500`/`502`/`503`/`504`) use this recovery lane; rate-limit codes retain the
pacing below. An unrecognized code defers only to a closed status `type` (Azure
documents mid-stream `server_error` as a 500 and `too_many_requests` as a 429;
OpenAI's `service_unavailable_error` is its 503). Invalid requests,
content-policy refusals, and unknown codes without such a type remain terminal
even when their diagnostic mentions transient failures, and record the bounded
provider code and type as `providerErrorCode` / `providerErrorType`. An error
event inside a Chat Completions stream is decided by the same closed codes and
types when its wording says nothing, but only when the chat's own model stream
raised it. A 4xx status in `code` other than 402, 408 and 429 is a refused
request; 402 and a 429 worded as exhausted quota are quota results. It is not
retried when text was already shown without a response id, because clients would
join that text to the retry's. The
failure/recovery `detail` preserves the exact provider message through 4 KiB;
larger messages keep a UTF-8-safe prefix and explicit truncation marker. SDK
error messages, tracing and worker public diagnostics stay structural.
Recognized safety diagnostics veto transient recovery regardless of a broad
server-error code; bounded terminal detail still participates in context-overflow
classification. Streamed terminals retain bounded Retry-After evidence before
the SDK discards the HTTP receipt, including long quota-reset hints.
An explicit provider retry hint is a lower bound. Rate limits wait for the
longer of the provider's `Retry-After` (60 s when absent) and an escalating floor
of 10 s / 20 s / 40 s / 60 s / 120 s (`PROVIDER_RATE_LIMIT_BACKOFF_MS`). Without
the floor, a one-second hint on a per-minute token limit spends every automatic
recovery before the window resets. Other retryable classes keep their existing
pacing.
Ordinary model rate-limit, provider-unavailable and upstream-connectivity
recoveries add positive-only random spread (up to 20% of the selected delay,
capped at 5 s). The worker samples this once when settling the attempt; the
returned delay and durable recovery event use the same value. Provider retry
hints remain a lower bound. Subscription capacity waits retain their separate
workflow jitter. Worker-owned main, compaction and title clients disable hidden
OpenAI SDK retries before client resolution; the durable worker recovery budget
owns retries. Standalone runtime clients retain `openaiMaxRetries`.
An exhausted API-key provider quota is not a rate limit and never spends the
ordinary provider-recovery retry budget:
a daily or monthly allowance (OpenRouter `free-models-per-day`, requests or
tokens per day), a used-up quota (`insufficient_quota`, "exceeded your current
quota", a reached usage limit), an account out of credits (HTTP 402,
"insufficient balance", `billing_hard_limit_reached`), or a 429 whose own
provider retry hint exceeds 15 minutes fails the turn at once with
`provider_quota_exhausted`, `retryable: false`, a `quotaScope` of `daily`,
`monthly`, `credits` or `quota`, plain-language copy, and the provider text as
`detail`. An ordinary chat's definitive `credits` refusal instead parks its
exact accepted turn on the same durable, named capacity waiter as a pinned
subscription. It notifies the owner (or the parent of a worker) once, holds new
inputs in the queue and keeps the input the turn already owns attached to that
nonterminal turn. Changing the chat's model releases the waiter. An API-key
route with no common balance probe uses the waiter's existing timer and
false-resumption backoff to try the blocked request itself, without making a
separate paid probe, changing models or purchasing credit. Daily and monthly
quotas and ambiguous transport failures do not enter this wait.
During a rolling deploy an older worker cannot claim a parked API-credit turn
or its exact recheck; the claim transaction rolls back before it can take input.
Ordinary short limits stay `provider_rate_limited` and retryable: an
explicit per-minute window (including snake_case metric ids such as Vertex
`requests_per_minute_per_project`), quota wording whose provider retry hint is at
most 60 s (Gemini reports per-minute limits with the same "exceeded your current
quota" sentence), and Google's bare `RESOURCE_EXHAUSTED`, which Google sends
with every 429 including short dynamic-shared-quota refusals.
`@opengeni/runtime`'s `provider-quota.ts` is the single classifier and evidence
reader (`classifyProviderQuotaError`): clients with OpenAI SDK retries enabled
classify a 429 as the exact `APIError` the SDK will throw and mark an exhausted
one `x-should-retry: false`, so the SDK veto and the worker never disagree about
one response. Codex and SuperGrok subscription transports keep their own quota
semantics (credential rotation and durable capacity waits) and never classify
here; the loose "429 ... usage limit" Codex cap wording counts as a Codex cap
only on a Codex transport error or an explicit `usage_limit_reached` type. A
quota refusal of a compaction request likewise ends as a terminal
`context_compaction_failed` with active history preserved instead of retrying,
and carries the same closed `quotaScope` marker. Failed session detail includes a bounded `failureDiagnostics` projection through
its durable event cursor. The browser uses it independently of retained timeline
pages; a newer accepted live failure supersedes it while detail refreshes. The
banner displays `providerRecoveryCount` only as the final consecutive automatic
retry streak, never as the total number of recoveries or failed turns. Missing
historical counts remain unknown.

Provider recovery copy is presentation only. A model-route recovery
(`provider_unavailable`, `provider_rate_limited`,
`provider_unknown_finish_reason`, `post_compaction_continuation_empty`) records
the accepted route's public display labels (`model`, `modelLabel`,
`providerLabel`) on its `turn.recovery.requested` event and on the exhausted
`turn.failed` event. `provider_unavailable` / `provider_rate_limited` also carry
a closed `providerCondition` (`overloaded` for HTTP 529, Anthropic
`overloaded_error` or provider "overloaded" wording; `unresponsive` for stream
or transport timeouts; `blocked` when OpenAI ends a Codex answer it had begun
with a bare "Request blocked."; otherwise `unavailable` / `rate_limited`), and every
recovery event carries `maxProviderRecoveryCount`. These presentation fields never
grant retry authority. Free-text overload wording alone retains the default
five-retry budget; only the structured Claude overload policy below changes
pacing and the maximum count. The exhausted `error` names the
model and condition, for example "Claude Opus 5.5 is overloaded at the provider
(Amazon Bedrock). Opengeni retried 5 times without success. Try again in a few
minutes, or switch to another model." `@opengeni/react`
(`lib/provider-recovery.ts`) composes the same sentences from these fields for
the live `ProviderRecoveryNotice` above the composer ("… — retrying (attempt 2
of 5)…", shown only while the active turn is `recovering`, never as timeline
rows) and for failure text, including legacy events without labels. Two indexed latest-event reads select this
projection; detail polling never aggregates the session's lifetime event log.
A `blocked` answer is retried exactly like `unavailable`. Opengeni's own web
app says that OpenAI blocked it (`nameProviderBlocks`, from the `refusalAdvice`
feature); embedded surfaces leave that off and show the "temporarily
unavailable" text, which is also what `turn.failed.error` records, so no product
says that OpenAI blocked an answer without choosing to.
The same notice explains a turn parked behind a sandbox lifecycle transition
(`turn.recovery.requested` reason `sandbox_deadline_rotation`,
`sandbox_lifecycle_transition`, or `sandbox_lease_superseded` with a recorded
pending transition): for example "The sandbox reached its maximum lifetime, so
Opengeni is moving the workspace to a fresh sandbox…", or a saving, recovering or
moving sentence chosen from the recorded `transitionReason`/`rotationReason`,
with "The turn continues automatically as soon as the sandbox is ready." It has
no attempt counter because the wait has no retry budget; the turn resumes on the
lifecycle wake.

**Organization sandbox capacity.** A turn that would start a new box while its
organization already runs the most boxes its plan allows
(`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`, `runningBoxesPerOrganization`; see
[deployment](deployment.md)) is not given one: the cold election returns
`fenced` reason `organization_sandbox_capacity`, registers no holder and
licenses no provider create. The worker settles it like any other lifecycle
transition (`sandbox_lifecycle_transition`, `transitionReason:
"organization_sandbox_capacity"`, `organizationBoxLimit`), settling unstarted
commands as not started, and parks the same turn for
`ORGANIZATION_SANDBOX_CAPACITY_RETRY_MS` (one minute) with no retry budget and no
turn worker held. The replacement attempt asks again; joining or re-arming a box
that already runs never counts. This is a concurrency bound, never a run-length
limit: an admitted turn keeps its box for as long as it works. The same wait
applies to the per-person bound `runningBoxesPerPerson`. A tier that allows no
box (`restricted`) or an organization or person past today's box time
(`boxSecondsPerOrganizationPerDay`, `boxSecondsPerPersonPerDay`) never frees
within the turn, so admission raises `SandboxOrganizationBoxLimitError` instead
and the turn fails with its message (code `sandbox_compute_unavailable`, not
retryable); a turn that already holds the box finishes (see
[deployment](deployment.md), "Free compute bounds"). The lazy
provisioner never retries the transition in place.

**Durable recovery observability.** The control worker reads one content-free,
cross-workspace aggregate per minute,
`opengeni_private.summarize_session_recovery_backlog()` (migration 0633; the
older `count_session_recovery_backlog()` projects it), over sessions whose
active turn is `recovering` with no active attempt and whose latest attempt
closed `interrupted_recoverable`. It exports three gauges per bounded `state`
(`quiescence_missing`, `projection_stale`): `opengeni_session_recovery_backlog`
counts every such session, including ones legitimately sleeping in backoff;
`opengeni_session_recovery_scheduled` counts those still inside the backoff
their recovery request recorded; and
`opengeni_session_recovery_oldest_overdue_seconds` is how long the single
oldest one has been past its due time. A recovery is due at its exact attempt's
close plus the `continueDelayMs` recorded on that attempt's
`turn.recovery.requested` event (provider Retry-After floor, connectivity
pacing, or zero for worker shutdown/loss); `quiescence_missing` is due at the
close because the closing activity owes its receipt immediately. An effectively
paused, already quiesced session is excluded until Resume. The critical
`OpenGeniSessionRecoveryBacklogStale` alert fires only when one session stays
more than 10 minutes past due (overdue > 5 min held for 5 min), so sustained
429s that always keep some session in backoff do not page. Never alert on the
backlog count alone.
### Session-work reconciliation (lost wakes)

A session moves only when a workflow wake arrives. Every producer commits its
wake in the transaction that creates the work, and the dispatcher delivers
committed wakes, but a delivered wake can still be lost: a closing activity can
die before its receipt and wake, a workflow can accept a signal and close
without reclaiming, a worker can die. One definition says whether a session
has work: `sessionHasWork` is the admission peek (`peekSessionWork`) plus the
machine-input wake policy every producer applies
(`systemUpdateMayWakeSession`), returning why (`control_settlement`,
`approval`, `input_wait`, `active_turn`, `prompt`, `compaction`,
`machine_input`, `goal_continuation`) or null while the session waits on something whose own
transaction or timer wakes it (a live attempt, Pause, an admission block, a
capacity or held input wait, a held machine input, a cancelled, archived or
idle session). An armed goal continuation (an active goal whose continuation
wake revision is ahead of the observed one) is work only while the goal
materializer would act on it: not while the session is failed, paused,
blocked or has a turn in flight or waiting, not under a held
`wait_for_input`, a terminal compaction failure, an exhausted Codex failover
or a live subscription capacity waiter, since each of those declines without
observing the obligation and has its own wake. The reconciler wakes it
without materializing anything; a paced continuation whose delayed
`goal_idle_backoff` wake was lost gets it back at its original deadline.
One reconciler, `reconcileSessionWork`, run by the wake
maintenance cadence, wakes every session that has work and no wake pending or
delivered within `SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS`, no live attempt
and no attempt closed within `SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS`. Its
inventory (`list_quiescence_receipt_wake_repairs_v1`, which keeps its historical
name) is a superset discovered from the indexed places work lives; the
reconciler rechecks quietness and `sessionHasWork` under the session locks and
registers one ordinary queue wake. The reconciler selects that inventory by
setting `opengeni.session_work_inventory = 'v2'` for its listing transaction;
the previous release's quiescence repair calls the same routine without it
and receives exactly its original candidates while a deployment rolls. It replaced two special-case scanners, the
quiescence-receipt repair described below and the child-result repair, which
covered only those two kinds: a queued prompt, an answered approval, a
requested compaction, a timed-out input wait or any other machine input with a
lost wake had no repair. Enforcing a pending wake in every transaction that
leaves work was rejected: most stranding becomes actionable only through
elapsed time (a lease expiry, a process-exit deadline, the close grace), and a
delivered wake the workflow did not act on cannot be seen at commit.

The same work keeps a delivered wake from being acknowledged before it is
consumed (`markSessionWorkflowWakeDelivered`): besides a pending Agent Steer,
quiescence, prompt, machine input or due input wait, a closing workflow cannot
acknowledge an unclaimed compaction request (`pending_compaction`), an answer
recorded for its turn that requires action (`pending_approval_response`), an
armed goal continuation the materializer would act on
(`pending_goal_continuation`, except for a paced `goal_idle_backoff` wake,
which the workflow re-arms at its deadline) or a superseded input wait whose
settlement has not run (`pending_input_wait`).

The reconciler never wakes work that was already stranded when it shipped.
Migration `*_session_work_inventory.sql` records its own commit time once as
`opengeni_private.session_work_cutover_v1()` (replay keeps the recorded value).
A session is stranded before the cutover when it was created before it, its
wake is missing or was last updated before it, its latest attempt started
before it, and it has no queued turn and no pending non-child machine input
created since. Resuming such a turn, running an approval answered weeks ago or
firing a late schedule would act on stale context with possible external side
effects, so the ordinary inventory leaves these sessions out unless they are
directly paused (a wake under Pause only settles a missing quiescence receipt
or a recovering projection parked idle, and runs nothing, in both releases).
The rest are settled once. Each reconciler lap starts with the inventory's
settlement mode, selected by setting `opengeni.session_work_cutover_settlement`
for the listing transaction; the previous release's repair never sets it, so
during a rolling deploy it never sees (and cannot resume) these sessions. A new
routine was not used because the previous release's runtime posture rejects an
unknown callable SECURITY DEFINER routine. The settlement mode lists only
quiet sessions (no wake pending or delivered in the last two minutes, no live
attempt, none closed in the last two minutes) and only work the reconciler
settles, so it empties after the first laps. The settlement:

- supersedes every pending schedule fire from before the cutover, on a stranded
  session or not, paused or not, and skips its run with
  `scheduled_update_superseded`; the schedule's next fire happens normally. A
  settlement-only wake under Pause after the cutover (from either release) or
  a new message does not make a weeks-old fire current. Every claim of this
  release also drops them before admission
  (`supersedeScheduledFiresBeforeCutover`), so a fresh wake that reaches the
  session before the settlement lap does not deliver one. A fire that was
  pending at the cutover only because a turn was still running is dropped the
  same way (one run of that schedule is skipped); during the rolling window a
  claim of the previous release delivers such a fire as before, whether the
  session was claimed for a new message or woken by one of that release's
  two repairs (its child-result repair, or its quiescence repair for a
  recovering turn its original inventory selects, as it does today);
- stops an active turn that is recovering, waiting for capacity with no live
  subscription capacity waiter (a live waiter's own capacity transaction
  resumes its turn, so it is left to it), or in `requires_action` with its
  approval or human input answered since its current pause (an answer to an
  earlier pause of the same turn does not count), with the existing
  worker-loss outcome (`stopStrandedBeforeCutover`, ancestors first so a
  stopped parent is not woken by its child's result), under no Pause, so the
  person sees it ended and can resume it. A stop that fails or is interrupted
  records nothing and is retried on the next lap; one that declines only
  because the attempt still owes a writer records the worker-loss expiry
  marker in its own transaction. An approval still unanswered waits for its
  person and is not selected;
- when such a turn cannot be stopped yet, because its attempt still owes its
  quiescence receipt or an ancestor's or the workspace's Pause holds it, sets
  the existing worker-loss expiry marker (`workerLossResumeExpired` for its
  execution generation) instead. Both releases' claims stop a marked
  recovering turn instead of running it, also after a Resume. A recovering
  turn owing its receipt also gets a settlement wake, only when no queued
  turn or pending input would otherwise run with it. A directly paused
  session, selected only for its old fire, keeps its turn unmarked for the
  person's Resume.

Queued prompts and agent messages are kept, visible and recallable, but are
not dispatched on their own. Only marked, not settled further: a
`waiting_capacity` or answered `requires_action` turn that still owes its
receipt or is held by an ancestor's or the workspace's Pause (the claim honours
the marker only for recovering turns, as before; nothing wakes them on their
own). New work created after the cutover makes such a session ordinary again,
and the reconciler wakes it like any
other. Remove the settlement mode, its application code and the cutover
function once the release has run everywhere.

The reconciler also repairs `quiescence_missing` sessions: when the
closing activity died before its receipt (or the workflow saw a still-leased
activity and closed), nothing else revisits the session. A bounded,
identity-only inventory (`list_quiescence_receipt_wake_repairs_v1`, migration
0701) finds attempts closed more than two minutes ago (the `runAgentTurn`
heartbeat lease, after which the workflow can prove the activity gone) with no
undelivered wake and no wake in the last two minutes (migration 1260; it was
ten, which coincided with the alert below so a normal self-repair paged).
Both windows are `SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS` and
`SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS`, so a stranded recovery is re-woken
about four minutes after its close, and
`apps/worker/test/session-recovery-repair-alert.test.ts` keeps that clear of
`OpenGeniSessionRecoveryBacklogStale`. The scoped repair rechecks them under
the session locks and registers one ordinary queue wake. It writes no receipt:
the woken workflow still proves through Temporal that the exact activity is
gone and rechecks both writer gates before `reconcileSessionAttemptQuiescence`
commits. A paused session then parks idle for Resume as usual.
This inventory reads every tenant's sessions,
so each call opens the wake dispatcher's `wakes` maintenance claim for its own
transaction (migrations 1672-1677). Under an owner without `BYPASSRLS` (the
posture in `docs/deployment.md`), it previously saw no rows and repaired nothing.
Migration 0764 extends that same inventory to quiesced recovering logical turns,
regardless of a stale idle/queued session projection. Its scoped repair uses
`peekSessionWork` before waking a quiesced turn, preserving Pause, admission,
capacity and sandbox setup/lifecycle blockers. Current runnable recovery wakes
cannot be acknowledged merely because Temporal accepted a signal; claim of that
same turn consumes the obligation.
A quiesced turn parked by Pause (direct, ancestor or workspace) is a durable
wait for Resume, not a lost wake: migration 0880 omits it from that inventory
once its projection is no longer `recovering`, and likewise omits quiesced
turns behind a durable admission block or a sandbox setup outcome-unknown or
recovery-exhausted marker. Each of those blockers commits its own wake when it
clears, and the state-derived predicate rediscovers the session as soon as it
does. A paused turn whose projection still says `recovering` stays
discoverable; its repair wake (`cancellation-wait` peek) runs the DB-only
projection settlement that parks it idle, after which it leaves the inventory.
Migration 1724 extends the inventory and its scoped recheck to worker deaths:
attempts closed `lease_lost_recoverable` after the heartbeat timeout. Their
dead worker writes no receipt, and when it left a sandbox request open the
reconciliation right after the closure answers `pending` (the request can be
settled only after the worker's process-exit deadline), so the workflow
closed and nothing woke the session again: it showed `recovering` forever,
also after Pause. Now the repair wakes it after the close grace; the
reconciliation settles the request, writes the attempt's receipt like a
worker-shutdown one, and then admits the same turn again, or under Pause
parks the session idle (`paused_recovery_settled`) for Resume. The inventory
applies a quiesced turn's pause and blocker filters to a worker death even
before its receipt, and the scoped repair wakes it only when the peek routes
it to that reconciliation or to admission; one waiting on its own blocker is
woken by that blocker's clearing. A late worker whose fenced activity drains after
the heartbeat timeout may also write its own attempt's receipt, the same
drain-backed receipt an interrupted attempt writes. A worker death the
repair finds is resumed only while recent: within
`workerLossResumeWindowMs` of its close, which is the turn worker's
process-exit deadline (the same one the reconciliation applies) plus
`WORKER_LOSS_RESUME_WINDOW_MS`, 15 minutes (the longest backoff any recovery
may request). After that deadline a normal worker death resumes within the
close grace and the wake quiet window. `closed_at` is written when the
heartbeat-timeout recovery runs, so an outage of the workers that detect the
loss does not count. A turn-worker backlog longer than the window does: a
resume still waiting for a turn worker then stops like any other expired
loss, by design of the rule. Only the
repair applies the window, to an unpaused loss that nothing else resumed:
Pause, Resume and blocker waits resume through their own wakes and never
count against it, and a paused one still parks idle for Resume. An expired
loss is not run again. With nothing left to settle, the repair stops it
directly (`stopExpiredWorkerLoss`, failed with code `worker_lost` and the
person-facing reason "Stopped: this reply was cut off too long ago to
resume…"), without a wake that a worker of the previous release could claim.
One whose dead worker's requests are still open gets the
`workerLossResumeExpired` turn marker and its wake; the reconciliation
settles the requests and the claim then stops the turn the same way. The
person continues by sending a message, and a parent gets the ordinary
failed-child notice. This stops chats stranded before the repair shipped
instead of rerunning them. The backlog gauges above still count only
`interrupted_recoverable` closures.

Historical retirement is an explicit operator operation, never a reaper age
heuristic. Supply `MigrationRuntimeOptions.interruptedTurnRetirement` or a private
JSON file via `OPENGENI_MIGRATION_INTERRUPTED_TURN_RETIREMENT_MANIFEST` when
running migrations. Explicit retirement also works after 0764 was recorded
without a manifest; it is never silently ignored. The manifest has one operation UUID and at most 1,000 unique
session targets: account/workspace/session/turn UUIDs, workflow ID, exact turn
version and session event sequence. The migration aborts atomically if any
target changed, has another executable turn (withdrawn drafts are preserved), or lacks a closed, physically
quiesced recoverable attempt with no live writers. Canonical failure settlement
closes its interactions, fails pending inputs/runs, suppresses unchanged goal
continuation and changes the turn/session to failed. It creates no attempt or
prompt, and preserves history and Pause. After every target passes its reviewed
fences, a second phase appends one passive parent timeline receipt per retired
child in the same transaction. This phase order prevents a selected child's
receipt from invalidating its selected parent's sequence fence. The receipt is
visible when someone opens the parent chat, but creates no input, child outbox
row, wake, parent turn, goal continuation or model-history item. It supersedes
that child's obsolete pending nonterminal notices and exact retired-turn result
inputs/outboxes; earlier terminal answers and unrelated senders remain intact.
Captured retries of superseded outbox rows fail their source callback atomically.
Replaying the same manifest matches the exact audit receipt, not a newer epoch.
Without a manifest an ordinary upgrade changes only recovery discovery.
Operator reasons and manifest fences stay in the audit timeline; any realtime
terminal uses the existing generic failure projection and preserves earlier
context byte-for-byte. Deploy the notification-only retirement implementation
before applying a manifest: replay of an older actionable retirement receipt
fails closed rather than claiming that no parent execution occurred. Migration
0764's frozen SQL is unchanged; this is the migration runner's operator hook.

**Empty queued shells are projection repair, not turn retirement.** Session
creation now reserves an `idle` shell. Only `initializeSessionStartAtomically`
installs its first queued turn, events and wake. A failure before initialization
therefore leaves no imaginary queue, and a retry of the explicit create still
initializes exactly once. Never synthesize a turn from a shell's retained initial
message during maintenance.

For historical shells, the same manifest also accepts `emptyQueuedSessions`:
an array of `{accountId, workspaceId, sessionId, expectedLastSequence}`. Use
`targets: []` when repairing only shells. The combined manifest requires 1–1,000
unique sessions. Under the canonical locks each shell must still be `queued`,
have the reviewed canonical event sequence, and have no turn history or
`session.created` event, active pointer, active goal, pending input/outbox,
capacity waiter, live voice lease, admission block, input wait, compaction,
unfinished scheduled run or live physical writer. Every target passes in the
same all-or-nothing transaction as ordinary retirement. A stale target aborts
the batch rather than widening the selection.

Shell repair appends one `session.status.changed` audit event with
`code: empty_queue_projection_repaired`, `retirementOperationId` and
`repairedLastSequence`, then sets only the status projection to `idle`. It does
not change Pause, create a turn/attempt/history item/input/wake, or notify a
parent. An exact receipt replay never rewrites newer work. Ordinary upgrades
without a manifest perform no shell repair.

**Unwanted, never-run prompts require explicit withdrawal.** The same manifest
accepts `unstartedQueues`, with one entry per session:
`{accountId, workspaceId, sessionId, expectedLastSequence, turns: [{turnId, expectedVersion}]}`.
Every selected prompt must still be a queued human/API prompt with generation
zero, no attempt, no start time and no scheduled-run binding. The session must
be active under effective control (Pause is never changed), have no active turn
and retain the exact reviewed event cursor. All other accepted work, active
goals, waits, voice leases, physical writers, pending deliveries and unfinished
scheduled runs cause the complete manifest transaction to roll back. Include
the entire queue: an omitted sibling is never released by clearing the block.

The hook marks these prompts `cancelled` with `cancelReason: operator_not_run`,
appends ordinary queue-deletion audit events and one `unstarted_queue_retired`
status receipt, clears the admission block and leaves the session idle. It
creates no attempt, history item, executable input, parent notice or wake.
Existing prompt text, accepted authority and prior model context remain intact.
The exact operation/cursor/turn-version receipt makes retries harmless even
after a new human message arrives. This is not automatic error recovery, and
does not authorize replay of any retired message.

Skip-overlap schedule admission independently verifies an empty stale `queued`
projection under the session lock rather than trusting its label forever.
Accepted turns, pending input, active goals, live voice, waits and physical
writers still overlap; Pause still blocks. This admits only the new occurrence,
never replays historical work or changes the accepted account selection of a
capacity-waiting turn. A capacity waiter pinned to an allocator-disabled account
requires an authorized account change; time or a deploy cannot override it.

The chat Archive action needs `sessions:control`, regardless of the chat
creator, and applies to everyone. It refuses while something keeps the chat live
on purpose (keep-live unless the request confirms it, a repeating automation in it, a site
sign-in). Otherwise
it marks the tree archived at once: new messages, steers and agent sends are
refused, and machine inputs are settled like input to a cancelled chat. Running
work is left alone for the ten-second Undo window, so Undo returns the chat
exactly as it was. When the window ends, a delayed workflow retires the tree's
one-time automations, pauses active goals, and cancels running work as the
person who archived it (native cancel, so background commands are asked to stop
through the existing durable settlement protocol). The idle-session archive
then stores the chat as soon as nothing runs. Repeating an Archive changes
nothing. See [session storage
lifecycle](session-storage-lifecycle.md#archiving-a-chat).

Scheduled admission refuses an effectively paused session under every overlap
policy (`refusePaused`), not only skip: an occurrence queued behind a Pause
could neither run nor settle. Under the same session lock it distinguishes a
Pause of the chat or an ancestor (`session_paused`), a workspace Pause alone
(`workspace_paused`) and, for skip, busy work (`session_not_idle`). The
scheduler records `scheduled_session_paused` or `scheduled_workspace_paused` on
the skipped occurrence, and its detail page and run badge explain what must be
resumed. This describes the recorded skip, not a live assertion that the chat
is still paused. Opening the chat does not resume it, and skipped occurrences
are never replayed. A chat the run just created is never refused (it would be
left empty); a new-chat run checks the workspace Pause before creating it.

An explicit account pin whose allocator is disabled is classified as
`pinned_account_disabled`, not temporary quota exhaustion. It remains a durable
wait with actionable guidance to enable the account or change the pin; another
healthy account is never substituted. Reconciliation of an existing waiter
appends one new status event when the reason changes, so old waits receive the
same guidance without rewriting previous events or model context. Unchanged
polls add no event. Effective Pause still fences reconciliation and dispatch.

Build the private manifest with a read-only query (psql variables
`workspace_id`, `interrupted_before`, and a fresh `operation_id`). Review its
count and scope before supplying it to the migration runner. Selection is not
proof: the repair repeats all admission-independent safety checks under locks.
The cursor, not a potentially stale wide-row projection, supplies the sequence
fence. Do not commit the resulting identifiers to a public repository.

```sql
SELECT jsonb_build_object('operationId', :'operation_id'::uuid,
  'targets', jsonb_agg(jsonb_build_object(
    'accountId', s.account_id, 'workspaceId', s.workspace_id,
    'sessionId', s.id, 'turnId', t.id,
    'workflowId', coalesce(s.temporal_workflow_id, t.temporal_workflow_id),
    'expectedVersion', t.version,
    'expectedLastSequence', c.last_sequence
  ) ORDER BY s.id))
FROM sessions s
JOIN session_turns t ON t.workspace_id = s.workspace_id
  AND t.session_id = s.id AND t.id = s.active_turn_id
LEFT JOIN session_event_cursors c ON c.workspace_id = s.workspace_id
  AND c.session_id = s.id AND c.account_id = s.account_id
JOIN LATERAL (
  SELECT state, outcome, quiesced_at, closed_at FROM session_turn_attempts a
  WHERE a.workspace_id = t.workspace_id AND a.session_id = t.session_id
    AND a.turn_id = t.id
  ORDER BY execution_generation DESC, updated_at DESC, id DESC LIMIT 1
) a ON true
WHERE s.workspace_id = :'workspace_id'::uuid
  AND s.status IN ('idle', 'queued', 'recovering')
  AND t.status = 'recovering' AND t.active_attempt_id IS NULL
  AND t.updated_at < :'interrupted_before'::timestamptz
  AND a.closed_at < :'interrupted_before'::timestamptz
  AND a.state = 'closed' AND a.outcome = 'interrupted_recoverable'
  AND a.quiesced_at IS NOT NULL;
```

Verify that the exact operation settled its selected turns, emitted no new
attempt, and left no active pointer to them. Compare `retired` to the reviewed
manifest count; the other three counts must be zero.

```sql
WITH retired AS (
  SELECT session_id, turn_id, occurred_at FROM session_events
  WHERE workspace_id = :'workspace_id'::uuid AND type = 'turn.failed'
    AND payload->>'code' = 'interrupted_turn_retired'
    AND payload->>'retirementOperationId' = :'operation_id'
)
SELECT count(*) AS retired,
  count(*) FILTER (WHERE t.status <> 'failed') AS not_failed,
  count(*) FILTER (WHERE s.active_turn_id = t.id) AS active_pointers,
  count(*) FILTER (WHERE EXISTS (
    SELECT 1 FROM session_turn_attempts a WHERE a.workspace_id = t.workspace_id
      AND a.session_id = t.session_id AND a.turn_id = t.id
      AND a.started_at >= r.occurred_at)) AS replayed_turns
FROM retired r JOIN session_turns t ON t.id = r.turn_id
JOIN sessions s ON s.id = r.session_id;
```

Run the following immediately after the operation, or set `verify_before` to a
captured verification timestamp. `parent_receipts` must equal the manifest's
selected children with parents, and every other count must be zero. The start
check includes both `turn.started` events (including pre-existing queued turns)
and newly created turns/attempts. Unrelated human or already-authorized background
work during this window can produce starts; investigate any nonzero count rather
than attributing it automatically to retirement. Old unrelated pending inputs
are deliberately not hidden by these checks.

```sql
WITH retired AS (
  SELECT id, session_id, turn_id, occurred_at FROM session_events
  WHERE workspace_id = :'workspace_id'::uuid AND type = 'turn.failed'
    AND payload->>'code' = 'interrupted_turn_retired'
    AND payload->>'retirementOperationId' = :'operation_id'
), children AS (
  SELECT r.*, s.parent_session_id FROM retired r
  JOIN sessions s ON s.id = r.session_id
), parents AS (
  SELECT DISTINCT parent_session_id AS id FROM children
  WHERE parent_session_id IS NOT NULL
), operation_window AS (
  SELECT min(occurred_at) AS began, :'verify_before'::timestamptz AS ended FROM retired
)
SELECT
  (SELECT count(*) FROM session_events e JOIN children c
    ON e.session_id = c.parent_session_id
    AND e.payload->>'childTerminalEventId' = c.id::text
    WHERE e.workspace_id = :'workspace_id'::uuid
      AND e.type = 'system.update.settled'
      AND e.payload->>'notificationOnly' = 'true'
      AND e.payload->>'retirementOperationId' = :'operation_id') AS parent_receipts,
  (SELECT count(*) FROM session_system_updates u JOIN children c
    ON u.session_id = c.parent_session_id AND u.source_id = c.session_id::text
    WHERE u.workspace_id = :'workspace_id'::uuid AND u.state = 'pending'
      AND (u.kind IN ('child_requires_action','child_requires_action_resolved',
        'child_paused','child_waiting_capacity','child_progress')
        OR (u.kind = 'child_terminal_result' AND u.payload->>'turnId' = c.turn_id::text)))
      AS pending_retired_child_inputs,
  (SELECT count(*) FROM session_system_update_outbox o JOIN children c
    ON o.target_session_id = c.parent_session_id AND o.source_session_id = c.session_id
    WHERE o.workspace_id = :'workspace_id'::uuid AND o.status = 'pending'
      AND (o.kind IN ('child_requires_action','child_requires_action_resolved',
        'child_paused','child_waiting_capacity','child_progress')
        OR (o.kind = 'child_terminal_result' AND o.payload->>'turnId' = c.turn_id::text)))
      AS pending_retired_child_outboxes,
  (SELECT count(*) FROM session_events e JOIN parents p ON p.id = e.session_id
    CROSS JOIN operation_window w WHERE e.workspace_id = :'workspace_id'::uuid
      AND e.type = 'turn.started' AND e.occurred_at >= w.began AND e.occurred_at <= w.ended)
      AS parent_turns_started,
  (SELECT count(*) FROM session_turns t JOIN parents p ON p.id = t.session_id
    CROSS JOIN operation_window w WHERE t.workspace_id = :'workspace_id'::uuid
      AND t.created_at >= w.began AND t.created_at <= w.ended) AS parent_turns_created,
  (SELECT count(*) FROM session_turn_attempts a JOIN parents p ON p.id = a.session_id
    CROSS JOIN operation_window w WHERE a.workspace_id = :'workspace_id'::uuid
      AND a.started_at >= w.began AND a.started_at <= w.ended) AS parent_attempts_created;
```

The initial session status and replay cursor come from one SQL statement
snapshot, so a concurrent revival cannot pair an old failed status with a cursor
that skips the revival event. Diagnostic text is decoded through the lossless
storage codec before its bounded logical prefix is returned; omitted suffixes
are disclosed and exact event bytes remain in storage.

Session SSE and finite browser replay use `listSessionEventPage` byte selection.
Interactive pages select bounded candidates, then size only the payload prefix
needed for the page. They retain the exact full event and durable cursor; one
oversized event is delivered alone. Explicit continuation determines completion;
a short page never substitutes for that durable read result.
Larger and explicitly batched full reads also size only the needed prefix,
including its first byte-overflow row, while retaining their separate metadata
and payload statements. Candidate discovery still examines the ordinary filter
range; this does not make sparse filtering constant-time or provide a coherent
multi-statement snapshot. Compare exact-base results and local timings with
`bun scripts/operator/bench-event-metadata.ts <exact-base-commit>` using the
disposable PostgreSQL test environment. Keyed prefix planning adds overhead for
small payloads; the intended saving is avoiding unnecessary large-payload sizing.
The downstream one-frame queue cannot substitute for this upstream read bound.

Generic OpenAI-compatible model streams (the built-in OpenAI/Azure client and
registry chat/responses providers) carry two stall bounds in
`packages/runtime/src/model-stream-idle-timeout.ts`, measured only while the
consumer is waiting for the next chunk: no response byte for
`OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS` (default 5 min), or no SSE event that
carries model output for `OPENGENI_MODEL_STREAM_PROGRESS_TIMEOUT_MS` (default
10 min, never below the byte bound). Model output is a content delta (any
`*.delta` or `*_delta` event: text, reasoning, tool-call arguments), a finished
output item, a partial image, the end of the response, or untyped data such as
a chat-completion chunk (`isModelOutputStreamEventType` in
`@opengeni/network/stream-progress`). Comments, keepalives, status events
(`response.in_progress`), structural events (`response.output_item.added`,
`*.part.added`/`*.part.done`) and unknown event types keep only the byte
window alive. Registry providers may override
either with `streamIdleTimeoutMs` / `streamProgressTimeoutMs`. Every byte or
progress event resets its window, so neither is a model-call or run-length cap;
they bound a wedged stream that would otherwise hold the turn `running` with no
output. A stall raises a typed `ModelStreamIdleTimeoutError`, which records
what the stream sent (`streamEvidence`: event and progress counts, the latest
event type, and the waiting time since progress); it and a
fetch-layer `TimeoutError` ("The operation timed out.", raised by the runtime's
own socket idle timeout) classify as retryable `provider_unavailable` and use
the recovery below. Codex, SuperGrok, and Anthropic Messages keep their own
transport timers, with the same progress classifier where they bound progress.
The Codex WebSocket transport bounds progress the same way; Codex HTTP SSE keeps
only the silence bound, because its in-band keepalive during long silent
reasoning is indistinguishable from a wedged stream. Every Codex request
timeout records the same stream evidence on its `agent.model.request`
`timed_out` event, and the worker logs each failed or timed-out model request
(`model request did not complete`) under the attempt's hashed `correlationId`,
the key every other worker line for that attempt carries, with the timeout
class, transport and stream counts. Raw session, turn and attempt IDs stay out
of public logs; the session's events resolve the rest.

Required first-party MCP connect/tools-list connectivity failures (a refused,
reset or timed-out connection, including undici's `UND_ERR_CONNECT_TIMEOUT`, or
a 502/503/504) are the narrow exception to finite provider recovery. The
runtime stamps setup provenance only
at the verified required first-party boundary; generic socket errors, third-party
servers and tool invocations cannot acquire it. `first_party_mcp_setup_unavailable`
keeps the accepted turn recovering at a 30-second minimum pace until the API
returns, without a count or elapsed-time cutoff. History and quiescence gates,
Pause/Cancel and authority checks remain unchanged. Checkpoint database recovery
uses the next count only as an exact-state witness and preserves pacing; these
waits never spend or reset the model provider’s retry count. A durable wait
instant suspends its elapsed-time recovery window; the next provider recovery
resumes the remaining window, and a completed model response clears both clocks.
Authentication and protocol rejections retain their existing failure policy.
This does not replay tool mutations or repair already-failed
historical turns.

Default automatic same-turn provider/MCP recovery is finite: five
consecutive replacement attempts may be scheduled, and a sixth retryable failure settles the
same logical turn as failed with the original typed cause plus explicit recovery-
exhaustion evidence. This is an infrastructure retry budget, not a goal,
continuation, model-call, or run-length cap; a later human/API prompt may retry as
new accepted work. If an operational database outage interrupts the recovery
checkpoint itself, the existing post-claim failure wire carries the immutable
turn identity, classified provider cause, and exact next recovery count into the
DB-only control lane. That lane accepts the checkpoint only when the identity
still owns the attempt and the count is exactly one beyond durable turn metadata;
ambiguous commits and stale replays therefore cannot reset the retry budget.

**Confirmed Claude overload has a longer, still finite window.** A retryable
`provider_unavailable` failure must retain a typed `AnthropicRequestError` and
either an authoritative HTTP 529 or the structured `error.type` exactly
`overloaded_error` with a 5xx status. A definitive outer client status wins over
an inner server error. Keyword-only overload labels, unknown types, invalid
requests, authentication/permission failures, account quota, other providers,
generic 5xx and transport failures do not gain this policy. Their existing
classification, capacity-wait semantics and recovery budgets remain unchanged.

The internal durable reason `provider_overloaded` selects at most **15
consecutive replacement attempts within 15 minutes** of the first durable
recovery checkpoint. The original same-turn `providerRecoveryCount` and
`providerRecoveryStartedAt` survive worker replacement; a missing, invalid or
future clock fails closed, never starts another window. The first five delays
remain 2 s / 5 s / 15 s / 30 s / 60 s; later delays use 60 s. Positive jitter and
Retry-After can lengthen these waits but cannot push a replacement to or beyond
the deadline. Such a hint stops automatic recovery instead of being shortened.
Claim and the final pre-provider-dispatch checkpoint also reject a retry whose
timer, queue or preparation outlasted the window. A queued retry rejected before
dispatch is not counted as an executed retry. Exhaustion retains the public
`provider_unavailable` classification, selected maximum, actual retry count and
`providerRecoveryExhaustedReason` (`deadline`, `retry_limit` or `invalid_clock`).

**An offline machine waits for its connection to return.** When the machine
running the turn loses its internet connection, five quick retries cannot
outlast it, and every running turn used to fail within about two minutes. A
retryable `provider_unavailable` or `upstream_connectivity_unavailable` failure
with no HTTP status, no request timeout and no function-tool origin is an
unreachable endpoint when its cause chain shows the provider was never reached:
a temporary name-resolution failure
(`EAI_AGAIN`), no route (`ENETUNREACH`, `EHOSTUNREACH`, `ENETDOWN`), a refused
connection (`ECONNREFUSED`, `ConnectionRefused`, `FailedToOpenSocket`, or the
runtime's exact "Unable to connect" message), or the OpenAI SDK's opaque
`Connection error.` with no code anywhere on the chain. A dropped or slow
connection (`ECONNRESET`, `ETIMEDOUT`), a name that does not exist
(`ENOTFOUND`), TLS failures and every HTTP status keep their existing policy.
No-route codes are now retryable at all; before, they failed the turn at once.

An unreachable endpoint alone does not say the machine is offline: a
misconfigured or stopped custom endpoint looks the same. The worker therefore
asks its own connectivity signal, a TCP connection to well-known anycast
addresses by IP (no name lookup, no data sent, at most one probe per 15 seconds).
Only when none connects does the failure select the internal durable reason
`provider_unreachable`. An online machine that cannot reach one endpoint keeps
the ordinary short budget, so a misconfigured endpoint fails within about two
minutes instead of parking the turn. A network that blocks every probe target
reads as offline and keeps the longer wait.

`provider_unreachable` allows at most **90 consecutive replacement attempts
within six hours** of the first durable recovery checkpoint, with delays of
5 s / 15 s / 30 s / 60 s / 120 s and then 300 s plus positive jitter. It uses the
same durable count and clock as the other windowed policies, so a turn whose
first failure was ordinary keeps that first clock. A failing model socket still
switches to HTTP at the fifth recovery, as for ordinary failures. The public
code stays `provider_unavailable`, a new message from the person ends the wait
as for every recovery, and a completed model response clears the streak. A
recovery that started offline and finds the machine online again counts its
earlier attempts against the short budget. Workers older than this policy treat
the reason as an ordinary recovery and exhaust at five.

**A full sandbox fleet is not a model outage.** The compute control service's
typed `ComputeControlError` (for example `503 no_capacity`, "no host can take
it now", while creating or waking a sandbox) and E2B's typed
`ServiceBusyError` ("no capacity to place a sandbox right now") are classified
before any model provider rule, at any wrapper depth: `cause` chains, the
agents SDK's `ToolCallError.error` when a lazily provisioned sandbox fails
inside a tool call, and `AggregateError` members. Capacity records
`sandbox_capacity_unavailable`; other retryable control service kinds record
`sandbox_service_unavailable`; non-retryable kinds (unauthorized, invalid,
not found, request mismatch) record `sandbox_service_refused`. Retry authority
is the error's own `retryable` flag (its kind), and an uncertain mutation
outcome anywhere in the same graph (the veto set used by every other same-turn
recovery) keeps the turn terminal. Service failures use the connectivity
backoff and the ordinary five-retry budget. Both carry no model route or
provider condition, and their live and exhausted copy name the sandbox, never
the model or provider.

**A full fleet is a wait, not a failure.** A capacity refusal is a dependency
wait like Opengeni's own tool service being unavailable: it spends no retry
budget (no `providerRecoveryCount`, so clients show "retrying automatically"
with no attempt count), pauses the windowed provider clock, and never
exhausts the turn. The turn parks as `recovering` in its backend's release
line `sandbox:<backend>`, or `sandbox:<backend>:large` when the refused box
was created large (see [paced release](#paced-release-of-parked-turns)),
its ticket kept on the turn as `sandboxCapacityWaitV1` with the execution
generation it parked in. The next refusal of the same wait (the turn's next
generation) keeps that ticket while the line has not reached it (a person's
message released the turn early); any other refusal takes a new one at the
back.
The recovery's backoff is the line's estimate of the ticket's admission,
bounded to 2 s–5 min; once it passes, the admission peek asks the line and,
until it admits the ticket, answers the same `admission-blocked` /
`recovery_backoff` wire with the admission time as `notBefore`, which every
workflow release already waits on. So when the fleet is full only a trickle
of parked turns probes it, and when room returns they come back in order and
paced, never all at once. A person's new message ends the wait at once, as
for every recovery. The line only paces: if it cannot be read or written the
turn still waits, at the 60 s backpressure delay plus positive jitter. Workers
older than this rule treat the reason as an ordinary five-retry recovery and
write no ticket, so their turns are paced by their own backoff alone. The
compute client asks again after a `no_capacity` at most once, and only when
the answer came quickly: a control service that waits for elastic capacity
(a cloud group scaled to zero) already asked every host before answering, and
one that does not answers at once, so one more ask rides out a placement
race without repeating the fleet-wide fan-out four times. A wake that ends at
the service's deadline still waiting for room answers `no_capacity` too; older
services answer `unavailable`, which parks the turn as a service failure after
the client's own retries. Other retryable
kinds keep its bounded retries. Any other sandbox provider SDK failure wrapped as
`SandboxProviderError` that the provider rules would label
`provider_unavailable`, `provider_rate_limited` or `provider_quota_exhausted`
is relabelled `sandbox_service_unavailable` with the same retry authority.
Clients show only the authored copy for these codes; the service's own text
stays in `detail` for diagnostics. Before, the 503 read as a model provider
5xx (`provider_unavailable`, "<model> is temporarily unavailable at the
provider"), and the tool-wrapped form failed the turn with no code.

The DB-only checkpoint-outage wire preserves the exact next overload count and
bounded delay (including Retry-After); it cannot promote another cause to the
larger budget. Legacy wire results without a delay preserve their prior workflow
timer behavior. A completed, exact-attempt model response or committed compaction
clears the durable streak and clock; first bytes, failed requests, waiting,
claims and process restarts do not. This is not a healthy-turn run-length cap.
Pause, Cancel, authority, quiescence and attempt fences are unchanged. Recovery
uses saved conversation/tool receipts, not another prompt, mutation replay,
account rotation or model switching.

**Release boundary:** ship the runtime's structured error-type accessor and the
turn/control workers plus their workflow bundle from the same source release.
An older worker may conservatively exhaust at five rather than continue the new
overload policy; mixed versions do not provide the new guarantee. There is no
database migration or configuration change. Source merge is not publication,
deployment or live recovery proof.

An accepted-model definition mismatch during mixed-version rollout uses that
same finite budget and backoff only for the typed configuration mismatch before
`turn.started` and before any model request. It reclaims the exact accepted turn
without refreshing its policy, model, billing source, or credentials. Malformed
policies, explicit provider/credential/billing identity changes, and other setup
failures are not admitted to this retry lane. No model
or tool history is replayed; normal control fencing and physical-attempt
quiescence still gate successors. Exhaustion reports the fixed definition
mismatch and configuration-recovery exhaustion, not a transient network failure
or Temporal's generic activity wrapper.
Every Steer commits a control wake revision, including when
the recovering turn has no live attempt. A later coalesced Send cannot downgrade
it to an ordinary queue signal, so the workflow interrupts the hold and processes
the new direction immediately.

Provider recovery telemetry records structural provider/model/cause labels:
`opengeni_model_recovery_total` distinguishes scheduled, recovered and exhausted
observations; `opengeni_model_recovery_delay_seconds` records scheduled waits;
`opengeni_model_recovery_duration_seconds` records elapsed episodes through the
first successful response, committed context compaction, or exhaustion,
including preparation and request time. The start timestamp survives worker
replacement in turn metadata and is cleared with the successful response or
compaction checkpoint. Skipped compaction does not close recovery. These are
operational observations, not billing or exactly-once audit counters. They include classified
HTTP-200 stream failures rather than treating HTTP acceptance as model success.
No request text, provider error detail, credential or session identity is a label.

Codex-subscription turns add one explicit recovery boundary before the model
run. The worker always selects and leases a credential atomically under the
workspace rotation-row lock; concurrent replicas
therefore observe earlier reservations. A second 401, 403, explicit quota, or
429 can quarantine that credential and requeue the same durable turn after a
conversation-truth checkpoint. Network/5xx/invalid-content/partial-stream
failures never rotate or blindly replay. The first accepted failover freezes its
enabled-alternate ceiling in turn metadata, so later pool changes neither strand
an originally permitted account nor extend the same-turn retry budget. The allocator, strict workspace scope,
five-hour reset semantics, and rollout fence are canonical in
[`codex-subscription-rotation.md`](codex-subscription-rotation.md).
The first successful lease also stores a bounded accepted Codex allocator-policy
snapshot in turn metadata. Re-acquisition and definitive-failure settlement use
that snapshot for active-pointer, rotation, strategy, and pin constraints while
using current account health/cooldowns; background policy changes affect later
logical turns. An explicit session account switch may revise selection for a
capacity-blocked turn under the allocator/session/turn/waiter locks, with a
closed attempt and matching wait generation. It preserves the accepted
credential source, authority, conversation history, and logical turn identity.
Immediately before provider dispatch, a missing or expired
last-confirmed lease deadline is treated as lease loss and follows lease-loss
settlement instead of reaching the provider.

SuperGrok/xAI uses the same provider-tagged durable same-turn wait protocol but
with its explicit workspace-or-user authority pool. A definitive typed or
marked 401, 403, or 429 may quarantine only the exact leased credential while
the attempt is atomically closed and preserved. HTTP 200 SSE terminals match
that 429 path only for known overload/rate-limit codes or the observed Grok
sentence "The model is currently at capacity due to high demand..."; isolated
"high demand"/"overloaded" wording is not enough. Ambiguous 5xx, partial
streams, and unrelated errors never walk the pool. See
[`supergrok-subscription.md`](supergrok-subscription.md).

When the policy-selected credential is allocator-disabled, or every
allocator-enabled Codex credential is unavailable, this recovery boundary
becomes a durable capacity wait for the current logical turn, whether or not the
session has an active goal. The worker atomically closes the exact
attempt with outcome `waiting_capacity`, leaves the turn and session
nonterminal with the same active-turn pointer, and stores one session-scoped
waiter fenced by blocked turn generation, accepted policy hash, and the
effective admission gate. An active goal adds an optional id/version fence; it
does not own the waiter or the turn.

The workflow waits for the earliest authoritative provider reset or a bounded
recheck. A provider whose usage read can end an exhaustion early (Codex,
SuperGrok) rechecks on a 1 to 15 minute backoff and re-reads usage for the
exhausted connections the turn may use before re-evaluating. Capacity-affecting writes increment a
same-transaction wake revision before a best-effort Temporal signal.
Duplicate/lost signals are harmless: row-locked re-evaluation is the sole
resume writer, and unobserved revisions repair commit-to-signal loss after
restart or `continueAsNew`; a signal delivered between waiter commit and the
activity result is compared against the workflow's pre-dispatch wake counters
and cannot be baselined away. Capacity return atomically moves that exact turn
to `recovering`; ordinary attempt admission then claims the same turn id with a
new attempt before provider/model/tool/billing work starts. It creates no
system update, new queue turn, user message, usage event, or goal continuation,
and it does not independently settle/requeue the blocked turn, poll with
inference, redeem a reset/boost entitlement, create a consent prompt, or borrow
another user's account. For SuperGrok, account reconnect,
allocator/rotation changes, and exact lease release durably advance the same
waiter plus workflow-wake outbox.

A human or operator's ordinary Send during the wait takes it over with Steer
semantics, exactly like a Send during `requires_action`
(`sendTakesOverActiveWait` in `packages/db/src/session-queue-commands.ts`):
the parked turn is superseded with its waiter and the new prompt runs next on
its own accepted model, so a person who switched model or provider after a
usage limit is never held until the reset. A queue-edit resubmission, agent
or machine input, and a Send to a paused or admission-blocked branch keep ordinary queue semantics
and remain behind the current turn. A session model switch
(`session_set_model`) releases the parked turn without a new prompt:
`releaseCapacityWaitingTurnInTransaction` deletes the waiter and moves the
same logical turn onto the new model's accepted policy as `recovering`, so the
work continues now on a model with capacity. A session or workspace Pause releases it too:
the waiter is deleted, the person's long-wait notification is withdrawn, and
the turn parks `recovering` with the session `idle`
(`paused_recovery_settled`), exactly like a paused running turn, so Resume
claims it again (and a model switch while paused moves it to the new model);
a turn that still finds no capacity then waits, and is announced, afresh.
A repeated Pause also releases a wait kept by an older pause. Session and workspace Resume, and a
Steer that automatically resumes a paused branch, register that wake for
every unblocked session with a shared-core waiter, a legacy waiter, or an
active turn still `waiting_capacity`. While a waiter is
effectively paused (only a pause from before Pause released waits keeps
one), capacity changes still advance its wake revision but deliver neither
the typed capacity wake nor a generic session wake, so a paused waiter starts
no workflow run per capacity change; the run Resume starts sees the unobserved
revision as an immediately due check. Steer, cancellation, and changes to the
optional goal, downstream accepted credential-policy hash, or blocked-turn
generation supersede the waiter/turn under their durable fences. Background
Codex rotation or pin settings do not replace the accepted snapshot. An explicit
account switch uses `switchSessionCodexAccount` to update a blocked selection,
record its control receipt, and request a capacity recheck atomically. Ordinary
lease claim reads that same revised selection; no new turn or automatic model
retry is created by the switch itself.

### Paced release of parked turns

Turns parked on capacity come back through a release line
(`capacity-release-line.ts`, table `capacity_release_lines`, migration 2056)
so a large backlog drains at the pace the system shows it can take instead of
all at once. A line hands each waiting turn the next ticket and admits tickets
in order. An idle line admits a lone ticket at once and restarts at 0.5 per
second in the statement that hands it out; tickets taken alongside it wait,
so the credit an idle line builds up never lets a burst through. A pace holds
for a 180 s probe window, long enough for a released turn to be checked
(including a subscription waiter's wake spread of up to 60 s), claimed and,
when there was no room after all, refused (the compute control service may
wait up to 120 s for elastic capacity first). Only a window that passes with
nothing refused doubles the pace, up to 20 per second; a pace that holds
keeps doubling as capacity grows. Only a
refusal that is news about the current pace slows the line: a released turn
whose ticket that pace admitted found no room after all. It pauses the line
for 15 s and halves its pace (never below 0.1 per second), once per burst.
A turn's own refusals slow its line at most once per 15 minutes, doubling
with each further slow of the same wait up to 2 hours (its place records when
and how often): refused again within that time, it only rejoins at the back
(restarting an idle line, so it never passes on credit) and backs off on its
own, waiting at least a pause and at least as long as since it slowed the line
(up to 5 minutes). When the current pace of a moving line admitted it, its
refusal still pauses the line for 15 s, keeping the pace, so a fleet that
stays full keeps holding every waiting turn back. One box that cannot be
placed while others can (its disk grew, its team's reach) so never keeps the
line at its floor, several such boxes slow it only while their cooldowns are
short but, for their whole wait, pause it each time the line reaches them,
holding off its doubling (with
ten of them, the drain once room returns can take about twice as long), and a
few turns waiting on a full fleet thin out their own tries instead of retrying
every pause. A placement signal on the line (a released turn that got its
sandbox) would tell those boxes from a full fleet; it is a follow-up.
The refused turn takes a new ticket at the back; the line never moves back
over tickets it already released. A refusal of a turn the line has not
reached, or a brand-new turn behind a moving line, changes nothing, so new
demand never stops the line. Each change is one statement: a ticket is an
atomic upsert and a change of pace a compare-and-set on `revision`, so no
worker holds the row. A refusal that slows the line takes its ticket in that
same compare-and-set, so no other worker ever sees the refused ticket admitted
before the pause it brings: turns refused together all wait out the pause.
Times come from the database clock. The line only
paces: a missing row admits everyone, a ticket newer than any the line has
handed out (its row was lost and started over) is admitted, a turn released
early (a person's new message) simply runs, and a line that cannot be reached
paces nothing. There are two kinds of line:

- `sandbox:<backend>`, one per deployment, and `sandbox:<backend>:large` for
  boxes created large, which need more room: turns that could not get a sandbox
  because every host was full ("A full fleet is a wait, not a failure" above).
  The refused box decides the line (the compute client marks a large box's
  wake or restart refusal): a large box refused while standard room is free
  never holds standard turns back, and a large create that fell back to the
  standard size, or a large session's standard box, was refused by the
  standard fleet and waits with standard turns. A refusal while the line was
  idle (the fleet filled) also pauses it.
- `subscription:<provider>:<organization>`, one per provider and organization: a
  parked waiter whose check finds capacity again takes a ticket (kept on the
  turn as `subscriptionCapacityReleaseV1` with its blocked generation) and
  resumes only once the line admits it. Until then it keeps waiting silently
  (no event, nothing it was told changes) and checks again at its admission
  time, at most 5 minutes out. A plain timer check is one read of the turn
  and its line, before any usage refresh or placement evaluation; a wake
  (capacity, goal or access news) or a waiter not evaluated in full for 15
  minutes (an ordinary parked check's cadence) is evaluated in full and
  keeps its place, so revocation, supersession and failover are never held
  up by the line longer than an ordinary parked check. A waiter whose
  turn holds no ticket reads its standing only once capacity is back. A
  waiter whose retry is still held, or whose read failed, takes no ticket,
  and a paused waiter gives its ticket up. When an admitted waiter's check
  finds the pool exhausted again, when the attempt its release started parks
  on its pool again (quota, a busy lease, API-key credits), or when that
  attempt finds the sandbox fleet full, the line slows (pace only; the turn
  drops its ticket and takes a new one at its next release), so the pool's
  backlog follows what the pool and fleet can take. The workflow's existing
  wake jitter still spreads each check.

Both turn keys are server-only: the public turn reads (`GET
.../sessions/:id/turns`) leave them out, since a sandbox ticket number is
deployment-wide.

Rollback: older workers ignore the table and the turn keys, so rolling the
image back restores the previous release. An operator admits every ticket of a
line with `update capacity_release_lines set admitted_through =
issued_through, advance_from = now() - interval '1 day', revision = revision +
1 where line = ...`; each parked turn then resumes at its next check: at most
5 minutes later for a sandbox line, and about 5 minutes plus up to 60 s of
wake spread for a subscription line.

Claude's exact serialized-byte preflight and a first pre-stream HTTP 413 use
the same activity-local checkpoint boundary. One durable logical-turn allowance
survives attempt replacement; a byte-fitted earlier prefix becomes a checkpoint
and its complete latest suffix remains active. A second size rejection stops
instead of replaying tools or looping. The checkpoint uses the ordinary Claude
serializer too; see [Claude byte recovery](context-compaction.md#claude-request-bytes-and-image-heavy-recovery).

Provider context-window overflow is also handled inside the activity, not by a
Temporal retry. When an OpenAI/Azure context overflow is classified,
`runAgentTurn` invokes compaction for the session's frozen mode: portable
Codex-local plaintext for non-Codex and portable-locked Codex sessions, or
Codex remote compaction v2 for `remote_v2` Codex sessions. On the portable path the summarizer
receives a bounded, protocol-valid temporary copy of structured active history
plus the checkpoint prompt. Portable Responses also detach optional stored item
ids from that copy while preserving required hosted/approval/program identities
and tool correlation. Only the Azure wire profile forces `tool_choice: "none"`;
other transports retain their existing behavior, including rejection of tool-only
summaries. See [context compaction](context-compaction.md#portable-responses-identity-regression).
Aggregate tool outputs are replaced oldest-first in
that copy; whole oldest user-delimited units are removed only if necessary. A
provider overflow gets one smaller refit, so the path performs at most two
provider calls rather than one failing request per history item. Other failures
propagate without changing active history. Remote v2 likewise keeps its first
request unchanged and, only for the exact `context_length_exceeded` code, makes
one same-endpoint retry with tool-result bodies temporarily reduced while every
message, reasoning item, call/result identity, checkpoint, and item position is
preserved. It never drops history units, folds chunks, or falls back to portable.
A Codex terminal SSE failure carried
on HTTP 200 is converted to one bounded, marked, non-retried provider error; it
cannot masquerade as an empty successful summary. After a fenced durable
replacement, the same activity, turn, attempt, and sandbox rebuild model input
and continue; compaction itself never creates queue or recovery work. If that
fresh continuation ends without any terminal model response, it is not accepted
as an empty completion: cancellation still wins, otherwise the compacted
checkpoint enters the ordinary bounded same-turn recovery path while newer
queued prompts remain behind it. Steer admission is immediate but deliberately
does not interrupt while the latest exact-attempt compaction landmark is
`started`, because an interruption row would also fence the terminal checkpoint
write. Once `session.context.compacted` or
`session.context.compaction.skipped` is durable, a waiting human/API or Agent
Steer cooperatively settles the ordinary turn as `superseded` before another
model request. A claimed standalone compaction instead completes its maintenance
turn, then the waiting Steer is first to claim. Pause and Cancel remain immediate
interruption fences.
A message sent with `delivery: "add_or_send"` and marked for the running turn
(architecture.md) never interrupts: at the next model-call admission the
stream ends at the step boundary, the message is appended to the history and
its own queued turn settles `superseded` with `targetTurnId` naming the running
turn, which continues in the same attempt. A pending Steer wins at that
boundary. If the running turn settles first (completed, failed or replaced by
a Steer), the message's turn is still queued and runs next as an ordinary
turn, so it is read exactly once; a Stop withdraws it with the rest of the
queue, as it does a Send.
A compaction cut short by its own attempt's cancellation (graceful worker
shutdown during a deploy, or any other Temporal activity cancellation) is not a
summarization failure. The worker classifies it structurally, from the attempt's
aborted cancellation signal or a typed turn cancellation error and never from
message text, and settles the started landmark as
`session.context.compaction.skipped(reason="interrupted")` without consuming an
explicit `/compact` request, then lets the cancellation propagate unchanged. The
landmark write is best effort: if a control already closed the attempt, or the
write fails, nothing is recorded and the cancellation still wins. Same-turn
recovery is unchanged; the recovered attempt re-evaluates the threshold or the
still-pending request and compacts again if needed
(`apps/worker/src/activities/agent-turn/compaction-interruption.ts`).
A no-shrink result publishes a clear recovery message and leaves the session
`idle`, so zero-progress churn cannot loop. Exhausted, empty-summary, or
otherwise failed compaction identifies compaction summarization or the provider
failure, never installs a mechanical summary, and preserves active history. A
failed same-turn recovery atomically settles the exact turn and ends that
workflow run. Every input already visible to the model remains delivered in
durable history; it is never requeued or terminalized. Newly arriving machine
updates remain pending. Without a newer actionable work wake, the workflow
cannot synthesize another goal continuation from unchanged history. A later
human/API prompt, Steer, explicitly requested Compact, or genuinely new machine
input may create newer truth and make one new attempt; machine input is new
when its pending event follows the failure's `turn.failed` event (see
[`context-compaction.md`](context-compaction.md)).

Resolved model context metadata is authoritative on every model-facing path.
For the Codex subscription catalog this means a 272,000-token raw window, a
258,400-token effective input ceiling (95%), and automatic compaction at
244,800 tokens (90%, reached with `>=`). Local checkpoint replacement retains
the newest user messages and system-role machine-input batches that fit one
cumulative 20,000-token budget, then appends the summary. Retained machine inputs
keep their original role and accepted goal snapshot, never become user intent,
and are never requeued. Remote v2 retains these system messages within the same
20,000-token budget. Automatic compaction uses provider-reported
usage only: the durable prior-call input count at a turn boundary, or the immediately preceding
same-activity provider total plus bounded newly appended input. With no bound
provider count, Opengeni sends the request and recovers from a genuine provider
context overflow instead of compacting from a whole-request approximation.
Each authoritative terminal response replaces the durable count with its usable
input count or null; an omitted count never leaves an older response active.
Local media-aware estimates remain confined to compaction-request fitting and
history-only replacement reporting. When a person's own turn in a root session
with no active goal or held `wait_for_input` completes with that durable count
already at the limit, the worker requests the checkpoint immediately after
settlement, labeled `proactive`; the same workflow claims it as the existing
standalone `source="compaction"` maintenance execution instead of the next
message waiting for it (`OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED`, default on).
The session counts as running while it compacts, and a capacity deferral drops
a `proactive` request rather than keeping it. See
[`context-compaction.md`](context-compaction.md).

Outside the explicit durable compaction transition, model-visible history is
append-only. Given an unchanged canonical prefix and runtime settings, every
later provider request must reproduce that serialized filtered prefix exactly.
Request-time filters may normalize computer calls, normalize provider item
identities, or bound tool output deterministically; they may not classify or
rewrite arbitrary textual content and may not remove or reorder an
earlier `view_image` call/result pair. Computer-use tools are likewise exposed
only when the caller supplies a proven visual transport: Responses wires
(including Gateway Kimi and SuperGrok) and Codex use `computer_*` function
tools with structured image results when the model catalog lists image input.
Gateway DeepSeek stays text-only and therefore receives neither image input nor
computer tools. Chat Completions receives no computer tools: tool results on
that wire are text, so a screenshot would become a base64 string rather than an
image the model sees.

Before model/tool work, a claimed turn inserts a first-class
`session_turn_attempts` row containing its exact Temporal activity id, current
trigger, monotonic dispatch generation, verified control revision, and write
lease. The same claim snapshots every per-session MCP approval policy under the
session lock and freezes the selected execution owner's exact personal-MCP
delegation snapshot. A real Temporal activity retry retains the activity id; a
re-dispatch creates a new attempt and captures the then-current policy. Every
event, model-history write, run-state write, compaction transition, tool receipt,
and terminal settlement must match that attempt. A heartbeat timeout can occur
before the activity commits its attempt, as can a schedule-to-start timeout.
Recovery records a durable `turn.dispatch.expired` receipt for that exact
attempt id under the same session lock used by claim. Its server-owned
`producer_id = opengeni:dispatch-retired:<attemptId>`, `producer_seq = 1`, and
null client-event id keep it separate from caller-controlled operation keys.
Claim requires the exact scope, event type and strict attempt/timeout payload;
duplicate recovery validates and reuses the same receipt without advancing the
cursor twice. A conflicting server receipt fails rather than forging expiry.
If timeout wins, a late activity cannot create an owner or consume pending
input; a new dispatch may
claim the preserved work. If claim wins, recovery closes that exact attempt
through the existing generation and physical-writer fences. Repeated timeout
recovery is idempotent, and Temporal settlement alone never revokes an owner.

Raw SDK tool call, result, and approval items are normalized to protocol JSON
before they enter the attempt-fenced `session_pending_tool_calls` receipt
ledger, the requires-action run-state snapshot, or a durable tool/approval event
projection. This uses the same boundary as canonical history: own object
properties with JavaScript `undefined` values are omitted as wire-absent
without mutating the SDK object, while undefined array entries and every other
non-JSON graph fail with the exact offending path. The lossless database codec
stays strict rather than silently changing arbitrary input.

A tool call's pending receipt and structural created event commit together
under one exact-attempt fence. Each completed result likewise commits its
receipt and exact structural output event together as the worker consumes it.
If a function fails before the SDK can return its batch, the SDK passes the
already finalized function outputs with the error in call order. The worker
drains those outputs for the current batch through the same receipt path before
handling the original failure. A fence or write failure during the drain takes
precedence; without durable evidence a result can still be unknown. An
interruption or cancellation is not evidence of completion. The batcher carries
the database-only mutation with that
structural event through its ordered drain. Internal SDK registration items
without a timeline projection retain their standalone receipt path.
Once the SDK's entire parallel batch is stable, its canonical history append
and proven receipt retirement share one transaction. History content, ordering,
prefix verification and the call/result-pair proof are unchanged.

That proof runs under the session's append fence, so it never reads the turn.
It looks the pending calls up by `session_history_items.tool_call_id`, which a
trigger derives from every written item (migration 1979, indexed by 1980), and
checks each match against the decoded item. A call whose pair the SDK history
does not hold yet (a native tool search completes first) costs one empty index
probe: the turn history sink carries its ID on every later history write until
one makes its result durable, and that write retires the receipt. Rows written
before 1979 have no derived ID, so a receipt whose call is only there stays
until its turn settles; rolling migration 1981 retired the completed receipts
whose pairs earlier releases had already written.

A newly committed completed-tool checkpoint permits final acknowledgement of that exact tool's completed
Connected Machine foreground operations. It does not wait for parallel SDK
history to stabilize: attempt-ending recovery preserves the recorded result.
Missing or duplicate receipts do not permit this incremental release. The
complete-turn durability hook remains the boundary for other accepted output;
session-owned background output uses its separate lifecycle. A complete verified
replay and awaited PostgreSQL output capture create an exact terminal custody
receipt. Its independent reconciliation claim retries final acknowledgement on
the immutable launch connection after worker loss, without executing again or
observing model completion. Publish success is a retry milestone; only an exact
native absence observation settles release. Missing retained output before
capture is recorded as unavailable, never inferred consumed.

Standalone pending-call registration retries PostgreSQL-confirmed deadlock (`40P01`)
or serialization (`40001`) rollback, with three total attempts and 25/50 ms
backoff. Its caller supplies the root database handle: each attempt re-enters a
fresh RLS transaction and checks the current turn attempt fence. Passing a
caller-owned transaction would use savepoints instead and is not this contract.
A duplicate must match the same tenant/session/turn/call identity, call type,
and decoded JSON structure with exact keys (no locale collation or Unicode
normalization); its originating attempt is retained. The duplicate acknowledgement
is not permission to replay an effect. Known transport failure evidence wins over
even a nested rollback SQLSTATE and stops retries. No transport/ambiguous-commit
recovery is supported, and inference/tool execution stays outside this
database-only boundary. Exhaustion uses the canonical sanitized persistence-error
projection; the original cause remains internal diagnostic evidence.
Atomic receipt/event checkpoints use the existing event-append transaction
retry boundary, not a nested receipt transaction. Its transaction-local receipt
helpers require the same allowed fence and verify the locked identity. Transport
evidence takes precedence over older rollback causes in that shared retry path
too, so a lost commit acknowledgement cannot replay a checkpoint.

A completed pending tool receipt retains two deliberately separate lossless
projections: the bounded SDK result item that may become model-visible history,
and the exact `agent.toolCall.output` value used by the durable audit event.
Normal publication and crash recovery consume the same retained event value, so
recovery cannot reconstruct a poorer MCP result from model-facing content or
drop open protocol extension fields.

Recoverable attempt transitions close ordinary in-flight receipts with an
explicit outcome-unknown result but preserve every receipt carrying an
`interruption_kind`. Those rows are the exact open-suffix authority a
replacement attempt needs to replay the original approval or human-input
trigger, including a result already consumed before worker loss. Capacity waits,
recoverable pause/maintenance, provider failover, graceful shutdown, and worker
death all follow that rule. Terminal failure/cancellation and superseding Steer
close the entire turn ledger. Recovery never reconstructs this authority from
history or `agent_run_states`. Successful completion consumes every receipt
of the turn whose attempt has settled (closed, and quiesced or never
interrupted), deleting only ledger rows without new history or events: a
completed turn owns no live tool call. Rolling migration 0673 removed
receipts that earlier releases left on completed turns with settled attempts.

For MCP, the runtime reads the complete provider `CallToolResult` through the
SDK's `callToolResult` seam and carries a private duplicate only until the exact
audit projection is durable. An HTTP-successful result with `isError: true`
therefore remains a failed tool outcome in live SDK state, model-facing history,
the pending receipt, the durable event, recovery, and the timeline. The
model-facing projection of a prefixed MCP result
(`omitStructuredContentTextDuplicates` in
`packages/contracts/src/mcp-structured-content.ts`, also used by the default
`ogtool call` print) keeps the result envelope but drops
a plain text block whose text is exactly a JSON serialization of
`structuredContent` (the MCP backwards-compatibility copy), so the payload is
not paid for twice. Prose, differing JSON, annotated text, non-text blocks, and
text carrying integers beyond the safe range stay; the durable event keeps the
exact result, and stored history rows are never rewritten. The physical
invocation boundary also records
`opengeni_mcp_tool_calls_total{outcome,tool,origin}` and
`opengeni_mcp_tool_call_duration_seconds{outcome,tool,origin}` with one closed structural
outcome: `success`, `provider_declared_error`, `auth_needed`,
`outcome_uncertain`, `timeout`, `cancelled`, `thrown_transport_error`, or
`thrown_protocol_error`, plus `rejected` when the server reports that it
refused the call as designed (the caller's arguments or the current state do
not allow it). See the
[server contract](mcp-surfaces.md#reporting-rejected-arguments-from-an-mcp-server).
The tool failure alerts leave `rejected` and `cancelled` out, and read
`opengeni_mcp_tool_calls_by_group_total` instead (see
[one chat or a server outage](application-observability.md#one-looping-chat-or-a-tool-server-outage)).
`tool` is bounded (`mcpToolMetricLabel` in
`packages/runtime/src/metrics.ts`): it is the tool name only for a verified
first-party server calling a name in the fixed first-party catalog, and the
single value `external` for every connector, API-integration, Codex Apps, and
custom tool. `origin` is `customer` for a server a customer attached and
`platform` otherwise (see
[application-observability.md](application-observability.md#our-tool-servers-versus-customers)).
Server, raw tool, tenant, request, error, and content values are
deliberately absent from labels.

First-party `session_create` and `session_queue_message` failures return an MCP
`isError` result with a bounded structured `{ error: { code, message } }`
projection. The durable tool-output event retains that raw MCP result, and the
React timeline promotes the two calls to worker rows that display the safe code
and message. Known authorization/control failures use fixed public wording;
unknown internal exceptions remain generic. This diagnostic projection does
not alter transaction admission, retry, or idempotency semantics.

Before a personal MCP is attached, the worker/Codemode boundary revalidates the
delegation's exact workspace membership, connection id, provider domain, kind,
owner subject, and active status. A missing, revoked, transferred, or otherwise
invalid row is never replaced with another subject's connection. Only that MCP
is omitted and the turn receives a bounded visible instruction explaining that
the source was not available and must not be claimed as used; unrelated tools
and work continue. Optional-server `initialize`/`tools/list` credential misses
do not create conversational `tool.auth_needed` cards. If the model makes a
concrete `tools/call` and authentication fails, the event includes that tool
name and remains actionable.

Session creation persists skill selection but never starts a sandbox. At turn
execution, bundled, curated, and inline session Skills use the shared
descriptor index and eager sandbox-free `skill_read`. Only an explicit
`skill_checkout` copies a selected Skill directory to the filesystem. The default
catalog includes `builtin:opengeni-client`, generated from the repository client
guide; an ordinary session can read it and its references without installing a
Skill, attaching a repository, or provisioning compute. Explicit host bundle
selections still narrow this catalog, including `[]` to exclude all defaults.
The worker discovers configured Skill descriptors during turn preparation, but
freezes the rendered catalog once per logical turn using an attempt-fenced history
receipt. The first catalog and subsequent changed catalogs are persisted developer
messages before accepted input; unchanged catalogs add no message. Earlier catalogs
remain byte-identical, and retries reuse their turn's receipt even if descriptors
changed meanwhile. The worker excludes this catalog from Agent.instructions.
Both compaction strategies restore only the latest configured catalog before retained
messages and the summary; receipts may reference inactive audit rows after compaction.
Empty catalogs explicitly report that no configured Skills are available. Provider
projection preserves developer messages for Responses and maps them to system
messages for Chat Completions without mutating canonical history. These descriptors
never grant authority. Contribution telemetry uses the frozen rendered catalog.
Existing sessions experience one instruction-prefix transition when this activates.
Standalone runtime callers retain their instruction-catalog behavior unless they
explicitly provide a durable catalog through skillCatalogInHistory.
Workspace-managed Skill reads return current authorized content, so a read can
observe a saved revision newer than its initial descriptor. Bundled/session Skill
reads use the selected attempt's artifacts. Read outputs enter ordinary tool-call
history. A repeated default `SKILL.md` read by the model returns a short
`alreadyInContext` receipt with the current revision identity instead of the text
when an active, call-paired `skill_read` result in this session already holds the
same identity and exact text. The check judges each result as the current model
receives it, after this turn's tool-output bound, so a result truncated when stored,
truncated by a lower bound of the current model, or stored as a view never counts. Compaction
marks those rows inactive, so the next read after compaction returns full text. The
lookup only saves tokens: when it fails, the read returns full text.
Explicit `paths` (the fresh-copy request, including `["SKILL.md"]`), `listFiles`,
and Codemode callers always receive content. The check reads only the acting
session's active history and leaves the tool schema, instructions, and Skill index
unchanged, so it does not move the cached prompt prefix.
An identifier that resolves to no configured Skill fails with the available
Skills listed by id and name only, the same set the index and `skill_search`
show. Entries resembling the requested identifier come first, the list stops at
25 entries or 4 KiB with a count that points to `skill_search`, and the requested
identifier is not echoed. `skill_checkout` resolves through the same reader and
fails the same way before starting a sandbox.
Every `skill_read` increments `opengeni_skill_reads_total{source, skill, kind, caller}`.
`source` is `builtin`, `session`, `workspace`, `organization`, `personal`, or
`unknown` for a read refused before a Skill resolved; `skill` is the built-in id,
or `custom` for every other Skill, so tenant ids, names, and requested identifiers
never become labels; `kind` is `full` (default SKILL.md read), `already_in_context`,
`files` (explicit paths), `list`, or `refused` (the read returned an error instead
of Skill text); `caller` is `model` or `codemode`. A successful model read also
carries a content-free `SkillUse` fact under MCP `_meta["opengeni/skillUse"]`:
the resolved id and source, a ledger `revisionId` or, for a built-in or session
artifact, the whole-artifact `contentSha256`, the kind, the UTF-8 `bytes` of the
text returned, `inIndex` (listed in this turn's frozen, model-visible Skill
index), and `searchedThisTurn` (returned by `skill_search` earlier in the same
attempt). The model output is the text part alone, so `_meta` never reaches the
model or model history; only the `agent.toolCall.output` event projection keeps
it. It holds no Skill text, user text, or Skill title; a read too large to show
whole keeps it beside the stored-result receipt. Codemode results never carry
it. The writer's `SkillUse` schema is closed; `skillUseFromToolOutput` reads a
stored event and drops fields a newer worker added instead of the whole fact.
The default `skill_read` (no `paths`) also returns a bounded `scripts` index:
each runnable file's path and first usage line (a shebang or script extension, or
any file under `scripts/` or `bin/` that is not a document or data file such as
JSON or YAML; at most 32 entries and 4 KiB,
with `scriptsOmitted` for the rest), so the agent sees the commands without a
checkout. Explicit `paths`, `listFiles`, and the tool schema are unchanged.
`skill_checkout` writes the selected files through one Channel-A
`fsWriteFiles` batch: normally one sandbox command, so one workspace mutation
admission and one `fs.changed` event, instead of several commands per file. It
never overwrites. A file already holding the same bytes is kept and reported
`unchanged`; any other existing entry, a symbolic link on the directory path, or
a path resolving outside the workspace fails before anything is written. A
request too large for one command (about 88 KiB of encoded content) runs
read-only checks first, then writes only missing files in batches, and reports a
later-batch failure as a partial mutation; repeating the same checkout finishes
it. A path whose directory chain alone cannot fit one check command is refused
as invalid rather than skipped. Optional `paths` copies exactly those files, for example one script to run.
Only a complete checkout that created its directory returns `revisionId` and
`scopeVersion` as a `skill_publish` base; any other result says
`publishable: false`, because a reused directory may hold files outside the
revision. Each call records `opengeni_skill_checkouts_total{outcome, selection}`,
`opengeni_skill_checkout_duration_seconds{phase, outcome}` (`resolve`,
`sandbox`, `write`, `total`; lazy box start falls in `sandbox` when checkout is
the turn's first sandbox use) and `opengeni_skill_checkout_files_total{result}`.
If repository resources are attached, ordinary repository setup first makes
their existing checkout available; runtime then indexes canonical
`.agents/skills` and compatible `.claude/skills` directories through the bound
sandbox session before the first model call. This performs no second clone,
copy, or manifest materialization. With no repository resource, that workspace
discovery capability is absent and cannot force provisioning. Repository descriptors
carry an exact `repository:` identifier and `repository_skill_read` reader; that
sandbox capability reads current files in place, including referenced text and
bounded file inventories. Configured `skill_read` stays sandbox-free and does
not resolve repository names. Identifiers cannot silently switch between these
sources, even when names match. Repository metadata uses the same YAML parser as
portable Skills, retaining multiline description text in the JSON descriptor.
When that strict parse fails, `parseLenientSkillFrontmatter`
(`packages/contracts/src/skill-metadata.ts`) recovers the top-level `name` and
`description` lines of common hand-written headers (an unquoted `: ` in a
description, tab indentation, unindented continuation lines, values starting
with a YAML indicator) and logs the bounded parser code plus key names, never
values. It never invents a name: a header without exactly one usable `name:`
line (an unquoted `null`, boolean or number is not a name, and stray
unindented text is never borrowed) is still skipped, and the "Skipped
repository skills" notice carries a `reason` for every omitted entry. Managed
and inline Skill admission stay strict.
Discovery, inventories, and reading accept ordinary files and directories;
symlink Skill entrypoints are excluded because portable filesystem APIs cannot
prove target containment. The repository index is discovered by the sandbox-SDK
capability, but the system prompt only carries a stable "Repository skills"
notice built from the search-path folders. The rendered index (a listing, an
empty, unreachable or degraded notice) is a durable developer history item on
its own session context channel (`ensureSessionRepositorySkills`,
`packages/contracts/src/repository-skills-context.ts`): the worker writes it
only when it differs from the latest item, freezes it per turn for retries, and
inserts it before the turn's first active history item. When a run stores a new
item, its model requests replace the run's durable history prefix with the same
rows re-projected with that item (`historyWithRepositorySkills`), so this turn's
requests and later turns' loaded history share one byte-identical prefix; a
mid-run rewrite of the input skips this. Deferred runs discover nothing up front:
they publish null, which freezes the turn on the earlier item so a later
attempt of the same turn cannot add one between its requests. A Skill added mid-chat, an unreachable
workspace or a deferred turn therefore never changes the system prompt, which
Claude binds signed thinking to and both providers cache. The index is fixed for
the bound capability; reads observe live edits or report missing files, and
rebinding refreshes discovery.
When discovery meets a typed unreachable workspace (a Connected Machine
`agentOffline` or control-timeout `SelfhostedControlError`), the bound
capability memoizes an explicitly unavailable, empty index and contributes a
short notice instead of failing instruction preparation; the next run rebinds
and discovers again. On every backend, including Modal, a failure that proves
the workspace answered but one search path or skill folder could not be used
(typed permission or not-a-directory errors, errno codes from a filesystem
call, a machine's consent, OS, run-as or payload refusal) skips only that entry,
listed with its `reason` under "Skipped repository skills"; other skills stay
indexed. A symlinked search path the confined file API refuses is skipped the
same way, like a symlinked skill entrypoint; it is left out of the notice only
when a sibling search path under the same root has skill folders (the usual
`.claude/skills -> ../.agents/skills`). Discovery bounds, no filesystem API, or an unusable folder
while comparing duplicate skills degrade the whole index to a short notice. Cancellation, fences, route and lease
transitions, a vanished sandbox (including Modal's bare `NotFoundError`), Channel
A's `ChannelAUnavailableError`, Connected Machine draining, replaced
connections and stream errors (`transport`), protocol and unspecified control
errors (`control_error`), Modal's untyped
`SandboxFilesystemError` (lost gRPC status or a killed filesystem helper),
transport loss and unrecognized errors still fail instruction preparation so
the turn's existing recovery sees them before the model runs
(`classifyRepositorySkillDiscoveryFailure` in
`packages/runtime/src/workspace-skills.ts`). Every failed discovery records
`opengeni_repository_skill_discovery_failures_total{backend, error_class, handling}`
and a content-free `Repository skill discovery failed` log line. In
`opengeni_sandbox_setup_operation_duration_seconds`, a read-only probe's
definite path miss (an absent `.agents/skills`) is `outcome="not_found"`, not
`failed`.

Host-owned rotating sandbox run credentials split resolution from sandbox
materialization when lazy provisioning is enabled. The worker binds and resolves
the exact accepted turn, attempt, shared sandbox group, initiator, and effective
backend once before model preparation so partial `auth_needed` state is available
as bounded model context and reconnect UI. Only the first actual sandbox
operation enters the existing single-flight provisioner, writes that exact
resolved material to the lease before the waiting operation, and starts renewal.
A model-only turn therefore owns no credential write, renewal, lease, box, or
exact-generation cleanup work. A turn without credentials checks, at that same first
sandbox operation, for files an earlier turn could not remove, and removes them
before setup and commands ([credentials](credentials.md)). Signed file resources are eager only on the exact
turn that attached them; historical attachment ids do not cause sandbox work.
Active model-history images are independently read from object storage. This-turn generated-video files may still copy onto the
box before dispatch; a copy miss is deferred like generated images (the
durable File remains) and does not fail the turn.

Modal materialization verification uses a fixed read-only provider probe inside
the original routed operation and capture gate. It starts once and advances its
own ephemeral output cursor until both streams are terminal; an initial output
page is not completion. It never borrows the parent workspace mutation's retained
command handle, weakens command persistence, or retries the clone/check/turn.
Success requires exit zero and the exact visibility marker. A 30-second
observation deadline and turn cancellation abort outstanding provider RPCs;
if either probe output stream fails, its sibling is aborted and both reads drain
before the provider-operation gate is released. The original error is preserved.
Aborting observation does not prove process termination. Deadline failures stay
unconfirmed and preserve the known provider execution identity in authenticated
materialization diagnostics. Other providers retain their existing verification
contract, and Connected Machine materialization remains a no-op.
Source-bearing `generate_video` calls join that same single-flight provisioner
immediately before inspecting their `/workspace` references and use the active
routed session. Text-to-video requests do not acquire a sandbox.

One model response's parallel tool calls are tracked as an in-memory settlement
batch while its stream is active; batch identity is not durable schema. A
completed response can reconcile and clear its exact call IDs even if an older
response left an unresolved receipt. Turn-end recovery searches both active and
compacted (inactive) canonical history. A complete pair made inactive by
compaction is consumed silently; it is never reactivated and never produces a
duplicate `agent.toolCall.output`. A still-active complete pair retains the
existing recovery projection because its receipt can mark a crash after memory
was saved but before the original event publish. Only genuinely unresolved
execution gets one explicit `interrupted / outcome unknown` closure.

Claim, interruption, and event-writing settlement share one lock order: the
workspace-control advisory lock plus `workspace_inference_controls FOR SHARE`
when the write is control-aware, then the actual `workspaces` row
`FOR KEY SHARE`, UUID-ordered sessions `FOR NO KEY UPDATE`, UUID-ordered event
cursors `FOR UPDATE`, UUID-ordered exact turns `FOR UPDATE`, and UUID-ordered
exact attempts `FOR UPDATE`. A stream-delta append holds its session only
`FOR KEY SHARE`, so a writer that skips the cursor and takes the turn or attempt
first (also through a foreign key) deadlocks with it at its first event.
Connection-use validation follows the same order but shares the session, turn
and attempt read fences (`FOR SHARE`): it changes none of those rows. Independent
connection uses can therefore validate concurrently, while lifecycle mutations
still conflict. The resolver joins the existing shared workspace-control advisory
queue before its control row, so new validators cannot bypass queued control
mutations. Its physical-request advisory lock still serializes audit replay.
Child-answer read acknowledgments use the same session/cursor/turn/attempt
prefix before updating turn metadata. The imported-archive write guard also
locks the session on a turn update; a turn-only acknowledgment would therefore
invert against claim, settlement, event append, or a parallel pending-result
writer. Repeated reads remain lock-free no-ops, and a busy acknowledgment stays
best effort without replaying the read tool or provider effects.
Workflow-wake failure marking also owns the control/workspace/session/cursor
prefix before its revision-conditional outbox update. The archive guard on the
wake row locks the session; an outbox-first update would invert against a goal
turn settlement that holds the session and enqueues its continuation wake.
The global dispatcher uses the same tenancy/control/workspace/session prefix
with nonblocking advisory acquisition and row `SKIP LOCKED`, then locks the
current due outbox row. Its unlocked preview traverses workspace/session UUID
order (not delivery priority) and does not pre-limit busy candidates; only
actually lockable wakes count toward the bounded batch. It revalidates due
time and undelivered revision under the locks, and retains the existing lease
backoff and control/unquiesced-interruption projection. Migration 0587 replaces
only the claim function, preserving its signature, owner, and app grant for old
dispatchers during a rolling release; old failure-marker binaries remain
outbox-first until the source rollout completes. Neither path retries delivery,
tools, or provider effects, and the imported-archive guard remains unchanged.
`lockWorkspaceInferenceControl` takes
`pg_advisory_xact_lock[_shared](hashtextextended('workspace-control:<id>', 0))`
in the same mode before the row lock. The row lock alone is unfair: PostgreSQL
lets a new `FOR SHARE` join a share-locked tuple without queueing behind an
already waiting `FOR UPDATE`, so with many sessions continuously claiming,
settling, and appending, a Pause/Resume could wait for hours while every
HTTP caller gave up and left its backend parked with a pinned snapshot. The
heavyweight advisory queue is FIFO, so a mutator waits only for the holders that
preceded it and sharers resume right after it commits. Only genuine control
mutations (Pause/Resume/Cancel, workspace Pause/Resume, auto-resume, settings
narrowing, quiescent tree deletion) take the exclusive prefix. Read projections
(`getSession`, session lists, discovery) read the control row with lock `none`
and never join the prefix queue. Send, Steer,
queued Steer, and realtime ledger sync use
`lockWorkspaceInferenceControlForAdmission`: the shared prefix while the target
branch is active (it still excludes every control mutation, so the observed
state cannot change inside the transaction), escalating to the exclusive prefix
for a paused branch only after rolling back a savepoint, because an in-place
upgrade deadlocks as soon as two sharers escalate together. Request-scoped API
mutations pass `workspaceControlRequestLockTimeoutMs()`: one wall-clock budget
shared by every lock step of the admission (advisory lock, row lock, and a
savepoint escalation), so the total wait never exceeds the bound. The budget is
the `@opengeni/config` setting `workspaceControlLockTimeoutMs`
(`OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS`, positive integer milliseconds,
default 20000, validated at boot); the API installs it into `@opengeni/db` once
at app construction through `configureWorkspaceControlRequestLockTimeoutMs`,
and nothing parses the env per request. Exceeding it fails with
the typed retryable `WorkspaceControlBusyError` before any write; `app.onError`
renders it for every route as HTTP 503 with `retryable: true`,
`outcomeUnknown: false`, and `details.code: WORKSPACE_CONTROL_BUSY`, the MCP
orchestration envelope reports `<tool>_workspace_busy` with a retry hint, and
Slack interactions keep the raw error so their classifier retries it. Worker
settlement and claims never pass a bound. The bounded request-scoped takers are
exactly: Send, Steer, queued Steer, Pause/Resume/Cancel, workspace
Pause/Resume, realtime ledger sync, queue move/edit/delete, composer draft save,
the MCP agent message and agent Steer, `updateWorkspaceSettings` (settings
narrowing, exclusive prefix), and `deleteSessionTreeIfQuiescent` (exclusive
prefix); each accepts an optional `controlLockTimeoutMs`, the API routes and
`@opengeni/core` commands pass the request budget, and a lifecycle caller that
omits it keeps the unbounded wait. The remaining HTTP-originated shared takers
stay unbounded by design: session create (`lockWorkspaceForSessionCreate`),
goal clear/update (`clearSessionGoal`, `updateSessionGoalWithEvent`), the
session MCP approval-policy and tool-policy writers
(`appendSessionEventsWithLockedSessionUpdate`, shared with worker writers), and
realtime session begin/end. They only hold `FOR SHARE`, so they wait solely
behind an exclusive holder or a queued mutator and never behind each other; a
bound there would trade a brief wait for a failed request. Generic
audit/title appends skip the control row but use the same
workspace-key-share prefix. Retained-screenshot prepare takes that same prefix
before insert so its turn/attempt FK checks cannot invert against event writers;
retry only that idempotent prepare transaction on `40P01`/`40001`. Event inserts also touch the workspace through their
foreign keys, so acquiring it later would reintroduce a claim/preemption
deadlock; the session lock excludes competing mutation while remaining compatible
with FK key-share checks. Start, requires-action, ordinary terminal, recoverable interruption,
supersession, and worker-death events commit
with turn status, session status/pointer, and `lastSequence` in one transaction.
Migration 0374 also advances `session_event_cursors` from an AFTER INSERT
statement trigger and rejects any non-contiguous batch. This is a rolling
dual-write/parity phase, not the allocator cutover: writers must keep locking
and updating `sessions.lastSequence` until Pause/Steer admission and every event
writer share the narrow cursor lock.

The cursor row also carries `project_list_key` (migrations 2175 to 2180): the
project list that shows the chat, so an index can hold each project's chats in
activity order for `view=project_chats`. Triggers write it with every change of
the session, in the same transaction; nothing else may. It only narrows what is
read. Access and filters are still decided on the `sessions` row, so a wrong key
can hide a chat from the preview but never show one the caller may not see. A
key can differ from its session only if triggers were bypassed (for example a
restore with `session_replication_role = replica`). The next change of the
session's project, archive state or visibility repairs its key. To repair all
keys, run this as a role that bypasses row-level security; it reports how many
were wrong, and it can be repeated:

```sql
WITH chat AS MATERIALIZED (
  SELECT id, CASE
      WHEN channel_id IS NULL OR parent_session_id IS NOT NULL OR archived_at IS NOT NULL
        OR content_archive_state IS NOT NULL OR site_access_root_id IS NOT NULL THEN NULL
      WHEN visibility = 'workspace_shared' THEN channel_id::text
      ELSE channel_id::text || ':' || owner_organization_membership_id::text || ':' || owner_subject_id
    END AS list_key
  FROM sessions ORDER BY id FOR SHARE
)
UPDATE session_event_cursors cursor SET project_list_key = chat.list_key
FROM chat
WHERE cursor.session_id = chat.id
  AND cursor.project_list_key IS DISTINCT FROM chat.list_key;
```

That statement holds every session until it commits, so on a large installation
run it per workspace (`WHERE workspace_id = …` in `chat`).

Generic appends and operation-keyed Agent Message/Steer commands retry PostgreSQL
`40P01`/`40001` only around their bounded, idempotent persistence transaction.
The pre-inference turn claim follows the same rule around its complete
transaction, reusing the exact workflow, run, attempt, and dispatch identities.
Provider inference, tools, live event publication, and workflow wakes remain after
that boundary and are never replayed. An exhausted or non-retryable database
failure surfaces as sanitized typed truth with SQLSTATE, stage, one correlation
ID, an equally sanitized typed cause, and allowlisted catalog identifiers—never
raw SQL text, a raw driver cause, or bound parameters.

An activity failure can occur before that transaction creates its attempt row.
The turn worker exports a stable typed Temporal disposition. Operational
database failures remain retryable. Other typed persistence rejections at the
exact `session_attempts.claim` stage with `retryOutcome = not_retryable` park
accepted work in `sessions.admission_block` with `status = requires_action`,
a sanitized SQLSTATE and `retryPolicy = explicit_recheck`; they are not terminal
failures and do not consume or rewrite queued turns, pending machine input,
history, grants, or captured principals. `OG001` identifies the exact reviewed
personal-resource initiating-membership guard; `OG002` identifies its matching
grant guard. Other errors, including unqualified `P0002`/`42501`, carry the generic
`database_claim_rejected` reason rather than a guessed authority diagnosis.
The control transaction compares the pre-dispatch session sequence/control
version and exact workflow/account, and refuses to park if a live attempt exists
or newer accepted work/control has won. A duplicate settlement is idempotent.
Claim, peek and wake acknowledgement honor the durable fence; unchanged blocked
work does not dispatch turn activities or schedule retry timers.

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

Migration 0483 is additive rolling storage. Its attempt-insert trigger prevents
old binaries from claiming through a stored block, but old workers can still
retry that rejection and old API workers do not implement explicit recheck.
Complete the API/control/turn-worker rollout before relying on the new behavior.
The workflow command change is patch-gated at each admission peek; pre-patch
commands retain their recorded shapes while the next live admission cycle can
activate the fix without a workflow restart. No migration backfills or
repairs authority, accepted input, or live session state.

Older histories retain their recorded activity arguments for deterministic
replay. A still-open legacy history records a tail patch after its historical
failure activity and follows the bounded re-peek path even when a rolling legacy
activity worker returned void; an already-completed history replays its original
close. A separate pre-claim-classification marker preserves the exact v2
failure-activity arguments for histories that already recorded that command;
new histories and open histories that have not reached it can send the trigger
and typed disposition fields. The upgraded
activity derives the stable workflow id and leaves the same
durable restart obligation. Migration 0238 seeds that obligation for
already-recovering active turns whose `active_attempt_id` is null and for every
effectively active pre-attempt claim shape whose existing wake revision was
fully delivered: queued turns, accepted approval responses, released capacity
waits, manual compaction, and pending internal updates. The cutover mirrors
runtime's recursive session/workspace control algebra and excludes live
attempts, unanswered approvals, real capacity waiters, compaction-failure holds,
paused work, and healthy undelivered wakes.

After a reviewed release reaches staging, run the dry-by-default event-ordering invariant canary
with `bun run canary:session-event-ordering`. Execution requires
`OPENGENI_CANARY_EXECUTE=1`, the API base URL, workspace ID, and exactly one
canary API credential. It creates one isolated `sandboxBackend=none` session on
a `codex/*` subscription model, immediately writes a first-turn title through
the normal API, and accepts only one model-usage event plus one successful
terminal event on a unique contiguous durable sequence. The operator output is
limited to safe IDs, event counts, sequences, and model name; credentials and
event payloads are never printed.
Pause closes the exact live attempt as `interrupted_recoverable` and leaves its
logical turn `recovering`; Steer normally closes it as `superseded`, makes the
steered human prompt first, and does not revive the old turn. The exact exception
is active compaction: while the latest exact-attempt landmark is
`session.context.compaction.started`, and for the whole lifetime of a claimed
standalone compaction turn, Steer records durable waiting work but inserts no
interruption. The terminal checkpoint write therefore remains authorized; its
first safe boundary supersedes the ordinary turn before another model request,
or completes standalone maintenance before the Steer claim. A missing or
already closed owner is an event-free stale no-op. This prevents a superseded
activity that keeps running from publishing contradictory history or terminal
truth without creating a compaction/Steer retry loop.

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
prefix and the worker delivers the row right after the producing commit; the
reaper covers crashes. In that prefix the parent session is only held FOR KEY
SHARE, so it cannot be deleted while the row that names it is written and its
own work and its other children go on. A producer that reads the parent's status
to choose who hears of a question, or writes the parent's timeline, takes the
parent's write lock with the child's instead. See
[`durable-agent-inputs.md`](durable-agent-inputs.md).

Normal idle completion performs goal evaluation, a final durable peek, and the
transactional `markSessionIdle` boundary without an unconditional five-second
grace period. The transaction rejects stale active/queued work and pending
runnable machine input before producing an episode-deduplicated parent result.
A signal accepted during the close chain causes another peek; later input
retains its durable wake and may start a new
workflow run of the same session, rather than coalescing into the prior idle
episode. The `session-normal-idle-no-grace-v1` patch preserves old recorded
timer commands for replay. Held input-wait, goal backoff, cancellation,
quiescence, and capacity timers are unchanged.

A child may report idle before its turn-end workspace review, as soon as its own
processes have ended: its credential renewals and cleanup wait on the sandbox,
which may not answer, and must not hold the result. A child whose own workspace
write is still open then reports after that cleanup instead. The early report
takes two commits. The first settles the child, with any wait its turn
superseded, and writes its complete result as a pending outbox row. The second
takes the parent's write lock and commits the parent input, its durable wake and
the row's delivery together; live notifications run after it. When the second
fails, the pending row stays owed: the workflow delivers it after review, or the
reaper does. Children of one parent often finish together, so their deliveries
wait for each other before they ask for the parent's row, in memory within a
worker and on a transaction advisory lock between workers. The parent's own
calls and Pause then wait for one delivery at most. Pending
keys stay fixed for older reapers that acknowledge by row ID. Capture advances
the delivered outbox key in the same commit as the revision, so a worker restart
cannot split those writes. A moved row's lineage keeps the key the parent
received it by. A recovering control worker also recognizes a
previous worker's obligation across review, metadata, background output and
rejected callbacks, but not across new work or wait settlement. Pause and Resume
give the child no work, so neither repeats a report; only after a report that
`failed`, on its way or in the parent's own queue, does Resume report again.
Recovery checks
the highest numeric idle key against indexed work boundaries rather than replaying
every chunk of background output. When an older worker left an obligation
at a previous key, recovery also reserves the latest key with a delivered
duplicate receipt (`lineage.duplicateOfIdleEpisode`) for rollback. Only the
original carries the obligation, even when it is still pending. A delivered
receipt follows subsequent capture events without moving the original. A held
wait is not a completion. Build the concurrent idle-episode index before
upgrading workers: large children otherwise sort their notification history.
Leave the index in place on rollback; older workers ignore it.

A workflow run closing during a current input wait or an active goal is parked,
not completed work. Idle settlement preserves that projection and durable wake
without creating a child terminal result. Goal completion, explicit goal pause,
failed settlement, and finished goalless work retain their existing callbacks.

Every child terminal result remains a durable pending machine input even when it
arrives late. It may autonomously wake an idle parent only while the parent has
an active goal, which is the durable obligation to keep working. A goal paused
only by its continuation ceiling (`max_auto_continuations`) counts: that pause
is pacing, not intent, so the arriving result resumes the goal in the same
commit (`goal.resumed`, `reason: "external_input"`) and then wakes the parent. A
no-goal parent whose ordinary turn completed, a goal paused by the user, API,
agent, limits, or no-progress policy, a completed goal, and an already-failed
parent are settled authority: the result stays pending for a later human/new-goal
turn and cannot manufacture a new inference or rewrite the settled public status
by itself. A result arriving while the parent turn is live remains available to
that turn's ordinary loop.
The provider-neutral coordination contract creates a child only for concrete,
bounded, independently useful work with a defined integration point. Parent
work must stay disjoint from the delegated implementation. Independent review
or comparison can examine the same subject with a distinct deliverable.
Delegation has setup and coordination overhead, so the default prefers a direct
answer for small work and a `session_queue_message` follow-up to an existing child
over another spawn. Explicit user requests and applicable Skill guidance for
delegation, independent review, or fresh workers override that default within
existing authority. For
multi-minute work with nothing else to advance, the parent calls `wait_for_input`
right after spawning; the child's terminal result wakes it and carries the
bounded final answer (`payload.finalAnswer`), which the parent uses directly,
reading the child's results when that copy is absent, truncated, or lacks needed
detail. No short execution wait or preliminary status recheck is required. The
out-of-turn deadline can span hours or days within the tool's limits, selected
for the dependency or meaningful monitoring rather than unchanged reassurance;
explicit user/task/Skill check or update cadences remain supported. A
`session_get` snapshot between waits is not new evidence. A parent joining a
short child inside its turn uses `session_wait` with `waitFor: "completion"`
before committing or publishing dependent work. `goal.completed` is a durable goal fact, not proof that the
child has emitted its final result. Completed commentary messages, maintenance
turns, and continuation segment settlements are also ignored until an ordinary
result-bearing turn settles. The ordinary `waitFor: "change"` mode remains
available for monitoring settled changes; it does not wake on streamed
commentary or on a final message before its turn settles.
Only physical attempt quiescence can clear the stopping projection.
When paused control remains authoritative after that receipt is durable, the
session parks as `idle` while retaining the same `recovering` logical turn and
active-turn pointer. This is projection settlement only: no claim, model/tool
work, queue row, or parent-completion notice is created. Resume later admits
that preserved turn with a new exact attempt.
Each Pause/Steer cause is a durable `session_attempt_interruptions` row; the
workflow's `sessionControl` signal is only a wake hint to settle those rows.
Wake repair treats only an undelivered control revision, an actionable
interruption, or a settled interruption whose exact attempt still lacks its
quiescence receipt as control work. A fully quiesced historical interruption is
audit evidence and cannot upgrade a later ordinary queue wake to
`sessionControl`.
For every accepted human/API prompt and Agent Steer, accepting a Temporal signal
is not an admission acknowledgement. While effective control is active, the
delivery path leaves the current coalesced workflow-wake revision
unacknowledged if any human/API turn remains physically queued, and leaves the
wake unacknowledged while the newest `agent_steer_instruction` remains pending.
An older prompt sender may still advance only its own stale revision because the
newer coalesced revision remains outstanding. The bounded outbox dispatcher can
therefore redeliver across a workflow close or `continueAsNew`; the
attempt-fenced Postgres claim consumes each prompt turn or newest instruction
once, so duplicate signals cannot duplicate inference. A real Pause is the
truthful blocker and may acknowledge the old revision; Resume commits a fresh
revision for preserved pending direction.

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

Sandbox lease warming has two distinct bounded waits. A turn attached to a
sibling creator waits at most `OPENGENI_SANDBOX_WARMING_TIMEOUT_MS` (default 600000) for that durable warming lease to settle. The creator records the exact
provider instance as soon as create/restore returns, then gives Modal's command
router a separate 60-second readiness budget before publishing the lease warm.
The two failures retain different typed stages, group and instance identities,
and truthful durations; a command-readiness failure is never rewritten as a
600-second provider-capacity failure. It terminates the unpublished instance
and rolls only the exact warming epoch back to cold. When that instance was
freshly created by the elected spawner (not an attached, resumed, or
provider-continuity box) and the provider confirmed its termination, the same
turn re-enters ordinary lease admission after a jittered 2 to 10 second pause,
because boxes created in one burst tend to miss readiness together and their
replacements must not re-synchronize. The budget is one replacement per turn
attempt, shared by the eager establish and every lazy-provisioner retry of that
attempt, so a typed lease supersession cannot multiply it. The replacement goes
through the normal epoch-fenced cold->warming CAS (or attaches to a sibling that
won it), records its own provider instance before readiness, and replays
nothing: no model- or tool-visible work ran on the discarded box. An
archive-restored box is replaced the same way: its failed rematerialization
leaves the lease cold with a retryable `degraded` restore of the same durable
revision for the pause, and the replacement re-rematerializes that revision
under a new rematerialization id. A second readiness miss, a spent budget, an
unconfirmed termination, or cancellation during the pause fails the turn rather
than rapidly creating sibling boxes. `opengeni_sandbox_readiness_replacements_total`
(`outcome`: `replaced`, `failed_again`, `replacement_failed`, `cancelled`,
`budget_spent`) separates replaced boxes from failed turns; the first miss is
still counted by `opengeni_sandbox_warming_timeouts_total`. Any later
display/setup failure follows the same owned cleanup path.

A cancelled creator (Pause, Steer, or a worker shutdown during a rolling
deploy) owns its own cleanup. Before publication it terminates its unpublished
box and rolls the exact warming epoch back to cold; after publication it never
terminates the box and only drops its holder, so the replacement attempt resumes
the same box by exact provider id. Because a provider establish has no portable
abort, the turn finalizer joins every still-running physical establish (bounded
at 60 seconds and independent of the finalizer cancellation signal) before the
activity returns, so a shutting-down worker cannot exit mid-cleanup and strand a
warming lease naming a terminated box. A cancelled sibling waiter stops polling
immediately. If a creator dies hard anyway, the warming-death reaper drains the
attributed instance; when that never-published instance (provider recovery
still `creating`) is then missing, the cold commit keeps the pre-warming restore
truth (pending archive restore, or nothing to restore) and records provider
`not_created`/`replacement_failed`, never `unrecoverable`, and emits no
provider-missing audit, operator event, or metric. Only a published box's loss
before capture is a lost-workspace verdict.

After a managed lease is warm, immutable Sandbox Environment setup has a second, setup-specific
single-flight boundary. One worker claims the exact `(lease epoch, provider
instance, setup spec hash)` receipt and runs the existing marker-guarded script;
sibling turns join or reuse its durable completion instead of entering the
sandbox concurrently. Join reads back off from 100 ms to a two-second ceiling
and reset when the durable revision advances. If provider execution succeeds
but database settlement is unavailable, the current turn does not replay the
script; after the bounded claim deadline, a successor re-enters the same
box-local marker and records completion. Failed setup remains fail-closed and
retryable. Per-turn Git/run credentials, Codemode tokens, Azure login,
repository clone authority, file resources, and generated media are always
prepared privately after the shared Sandbox Environment boundary.

Lazy establishment observes one correlation-qualified logical provision at a
time. Its terminal durable `sandbox.provision` event records a closed structural
stage/category/code plus internal-attempt count; expected lease supersession or
capture/rotation wait is explicitly distinct from an actual logical failure.
Provider create/resume ownership annotates the unchanged source diagnostic with
its typed boundary stage, and classification otherwise uses typed error properties
and provider status/code evidence—never arbitrary message matching. Metrics keep
logical terminal outcomes separate from internal safe retries. A typed transport
category is diagnostic only and never licenses replay of an outcome-unknown
provider create or operation.

A recovering turn fenced by an active sandbox rotation persists one exact
`(sandbox group, lease epoch)` lifecycle-wait marker. The session workflow sees
that marker during its ordinary database work peek and closes after the bounded
signal race window instead of reserving another turn-worker slot or repeating
sandbox provisioning. Every authoritative rotation-ending or epoch-advancing transaction enqueues a
durable workflow wake only for recovering sessions whose active turn carries the
matching marker. The next claim removes the marker and either rematerializes the
successor or reports the already-durable restore blocker. Non-rotation capture
transitions retain their existing short pacing, so healthy starts and unrelated
recovery paths do not gain a new query, timer, or synchronization boundary.

Lease liveness is not provider or workspace truth. The durable recovery
projection independently records provider existence, archive availability,
restore progress, and verified workspace readiness alongside lease liveness and
epoch. API attach/swap paths therefore resume the exact live instance and pass a
bounded command probe before reporting success. A legacy `warm` row projects to
`unknown` until that verification succeeds; a provider `NOT_FOUND` instead
retires only the exact `(lease_epoch, instance_id)` and advances the epoch once.

A lost provider is rematerialized by one cold-to-warming winner. Under the lease
row lock it selects one versioned archive revision. A native Modal revision must
match its immutable current artifact receipt, source mutation generation, and
canonical provider-workspace binding; the exact authenticated client embedded
in the created session must match that binding before hydration. The verified
native artifact also pins the restore client's workspace-persistence mode; the
process default governs only archive-free creations and cannot invalidate an
older selected revision. A real tar
revision instead carries byte/hash plus deterministic content-tree metadata.
Repeated starts with the same rematerialization id are idempotent; rivals and
stale progress/commit writes are fenced. Native restore trusts Modal's snapshot
semantics and verifies receipt/readiness; only tar restore verifies the restored
tree. A partial hydrate or failed verification terminates the unpublished box
and leaves typed degraded/unrecoverable state; it never publishes a clean
replacement, a previous revision, or a mixed snapshot. A legacy per-session
archive can participate only after its archive fields—never provider identity—
are imported and selected under that same lock.

### Current workspace retry and deliberate empty continuation

A degraded/unrecoverable verdict describes one restore attempt, not a permanent
ban on the conversation. A new cold election may revalidate the exact CURRENT
complete archive when its archive generation equals the workspace generation.
It never implicitly selects `archive.previous` or accepts a generation gap.
The cold election stamps the backend from the accepted session route; the source
archive envelope retains its original backend/provenance. Live instances and
outcome-unknown provider creates cannot be retargeted. Portable host archives can
restore into a remote provider after an object-store migration: the configured
store resolves the retained key, byte count and SHA are checked, and the hydrated
content-tree fingerprint must match before warm publication. Native provider
checkpoints retain their provider/binding constraints.

The existing session `sandbox-recovery` GET/POST surface also exposes `retry`
and `continue_fresh` actions to the canonical managed or built-in local human.
The latter requires `acceptEmptyWorkspace: true`, control of EVERY group member
under the exclusive workspace control fence, and a quiescent group. Group identity
is immutable: no private chat is detached to evade another member's authority.
Mixed-ownership groups require the operator path below. Both actions bind an
operation UUID to the exact GET `target` (session/group/route/authority/lease
epochs, generations, archive revision and restore verdict). A repeated identical
operation replays; stale selections and changed payloads fail. An uncertain POST
outcome is reconciled by read-only GET, never by automatically issuing new consent.

`retry` retains the archive and clears only the failed attempt verdict so the
normal verifier can run. `continue_fresh` explicitly authorizes an empty workspace,
retains the old archive and generation-gap evidence, and writes an immutable
receipt and `sandbox.recovery.selected` notice to every group member. It neither
rewrites messages nor rolls back external effects nor replays commands. The normal
restore/creation path still has to prove readiness. Empty publication advances
the workspace generation once; its receipt also retains the abandoned revision,
excluding that revision from ordinary and automatic historical recovery after a
later provider loss. An operator may still explicitly authorize historical recovery.
Every future agent attempt receives the discontinuity from its durable receipt
as a new turn-scoped operational notice at the history tail. Earlier items and
the legacy session-instruction prefix are never rewritten by this decision;
compaction does not erase the receipt. Migration 0871 requires
warning protocol v4 on affected turn claims, so older workers cannot silently
omit the new reason during a rolling deployment; ordinary sessions are unaffected.

Operators use the same decision seam through:

```sh
bun scripts/operator/sandbox-recovery.ts preview /private/recovery-scope.json
bun scripts/operator/sandbox-recovery.ts apply /private/recovery-request.json
```

The private preview JSON contains `accountId`, `workspaceId`, `sessionId`, and
`subjectId`. The application database configuration supplies operator authority;
`subjectId` attributes the audit and is not a grant by itself. The apply JSON adds
`request: { operationId, action: "retry", target }`, copying the exact preview target.
For deliberate empty continuation use `action: "continue_fresh"` and also set
`acceptEmptyWorkspace: true`. Preview is provider-free; apply persists the choice
but does not dispatch a turn. Retry the chat or send a new message afterwards.
If the group is active, quiesce its work normally and preview again. Do not edit
lease JSON, remove archive references, fabricate provider success, or reuse a
stale target. The historical-checkpoint CLI filename remains a compatibility alias.

An operator may explicitly authorize recovery from an older, verified checkpoint
after the provider is gone. `scripts/operator/historical-checkpoint-recovery.ts`
accepts `preview` or `authorize` and a private JSON input file. Preview needs
account/workspace/group IDs. Authorization additionally requires the exact lease
epoch, workspace and archive generations, selected revision, operation UUID,
operator subject, reason, and `acceptHistoricalCheckpoint: true`. Authorization
uses operator-controlled database access; the subject is audit attribution.
Activity checks reuse session control's pending-quiescence predicate: a historical
closed attempt without a quiescence timestamp is not itself an active writer.
Claimed/running attempts and actual pending interruption receipts remain blockers.
Every attempt in the group must be quiescent and the cold lease must have no holders or
unsettled mutations. The existing audit store retains that decision and its
generation gap. Neither generation nor checkpoint artifact provenance is
rewritten. Existing election, restore verification, and warm publication consume
the exact receipt; unrelated revisions or newer writes invalidate it. Only a
subsequent fresh checkpoint makes the archive current. This operation does not
resume a turn, modify session history, or claim recovery of unavailable writes.

### Operator recovery from an independent portable copy

Use this only for a lost Modal workspace with a **newer independent full tar**
and an older, still retained managed tar. A concurrent copy is not an exclusive
save: writes during or after capture may be missing. Browser state is separate.
Tell the people relying on it what may be missing. This path adds no message,
model instructions, tool, public consent or automatic recovery policy.

First verify the source lease, lost epoch, instance, generation, capture time,
matching tree observations and the full version-pinned storage readback.
Keep the independent object and receipt separately protected. Check worker
scratch space, destination space and streaming support. **All API, worker and
reaper processes must understand this selection before use. Do not roll back
with a pending selection.** Older readers cannot interpret the tagged historical
pointer and may make a different recovery decision. If a successor has been
used, preserve both histories and reconcile separately; never extract over it.

```sh
bun scripts/operator/sandbox-recovery.ts preview-copy /private/scope.json
bun scripts/operator/sandbox-recovery.ts decide-copy /private/decision.json
```

Use the four private scope fields above (`accountId`, `workspaceId`, `sessionId`,
`subjectId`). Preview returns `target`, ordered `members` including route and
authority epochs, `loss`, `liveness`, `selectedOperationId` and
`pendingFreshWorkspace` (`{ operationId, source }` or null). It is a snapshot,
not permission to proceed. The flat decision JSON contains the scope, exact
preview `target` and `members`, a new `operationId` UUID, a nonempty `reason`
without secrets, and one of:

- `action: "select"`, `acceptConcurrentGap: true`, `verifiedReadback: true`,
  `compatibleReaders: true`, `source: { leaseId, leaseEpoch, instanceId,
  workspaceGeneration }` from the original lost instance, the complete v1
  `descriptor` and `ref` from the independent upload, and `versionTokenSha256`
  (lowercase SHA-256 of the exact opaque storage version token in UTF-8, quotes
  included if present). Use a unique upload UUID scoped to the same group.
  No reduced save, host projection, raw version token or credentials.
  While an **automatic** empty-workspace decision is pending (no empty box
  published yet), also pass its exact preview operation ID as
  `supersedesFreshWorkspaceOperationId`. The selection replaces that decision
  in the same transaction and records it in the selection audit. It is
  required while one is pending and refused otherwise. A person's explicit
  empty-workspace choice, or an empty workspace already published, is never
  replaced. Members keep their earlier notice that the system chose an empty
  workspace; tell the people relying on the session that the copy was
  restored instead.
- `action: "withdraw"`, the exact `selectedOperationId` and
  `acceptResumeNormalRecovery: true`. Use a **new preview** after a failure.
  Withdrawal makes ordinary recovery choices possible again, including empty
  continuation if eligible. It is not a rollback of a published workspace and
  does not reinstate a replaced empty-workspace decision; a later one is a new
  decision with new notices.

The transaction checks the cold, idle group and original loss, rejects unresolved
creates and competing decisions, and waits for any matching late publication
window plus the decision delay to pass (retry the preview afterwards). Decisions
are audited and idempotent by exact request and operation UUID. On an unknown
result, reconcile preview and audit; a replay confirms the original decision,
not that it is still pending. Neither command starts work or contacts a provider.

Only an independently authorized turn of the selected session can perform the
normal cold restore. It must use a freshly attributed streaming destination,
verify the pinned bytes and tree, pass readiness and recheck the group and lease
before publication. Check `sandbox.portable_copy.verified` for that operation,
not just `sandbox.portable_copy.selected`. Publication consumes the selection,
advances the workspace generation and leaves CURRENT, PREVIOUS and archive
generation unchanged. Confirm a subsequent normal managed save. A failed or
stale selection blocks fallback; reconcile the create outcome, then withdraw
while quiescent and make a new decision if appropriate. Do not bypass a pause,
replay work or edit lease state to force a restore.

### Explicit same-session historical checkpoint consent

The managed browser exposes a separate public contract at
`GET|POST /v1/workspaces/:workspaceId/sessions/:sessionId/sandbox-recovery`.
GET is a bounded, provider-free projection. POST requires the canonical managed
human cookie or an organization key acting as one verified external user on
that user's own behalf (`asUser`), current session-control authority, an
operation UUID, explicit historical-checkpoint acceptance, and the exact
selection returned by GET. The external proof is request-local: a copied grant
or another workspace never qualifies.
The exact built-in local human may read GET to see the system-selected Retry
route; local mode cannot submit POST consent.
Agents, delegated bearers, bare API keys, service initiators, shared groups,
non-Modal homes, active foreign routes, legacy/unregistered archives, and
`archive.previous` are unsupported.

The selection binds session/group, tenancy and route epochs, lease identity/epoch,
CURRENT artifact and revision, capture timestamp, and archive/workspace generations.
The generation gap is not a count of missing edits or files. Conversation and tool
receipts remain; changes after the checkpoint are unavailable and external effects
are not undone. Historical checkpoint consent never resets to an empty workspace
or replays commands; the explicit current-workspace action above and the separate
system lane below are distinct decisions.

Consent takes the existing workspace tenancy fence exclusively before checking
complete group membership, including actor-hidden sessions. It then takes the
canonical workspace-control/session/lease prefix and requires a cold, instance-free
lease with no holders, unsettled admissions, retained processes, active attempts,
pending quiescence or queued work. Current authority is checked before receipt
replay. An identical receipt replays before mutable eligibility; a changed body
with the same key conflicts. Database guards prevent group attachment, route
changes and CURRENT artifact replacement while the restore owns its selection.
The referenced CURRENT artifact stays pinned against existing checkpoint GC.
Authority revocation is not blocked and invalidates restore authorization.

Consent accepted, restoring, and verified completion are distinct projection states.
The API uses the existing direct lease election/create/verify/commit lifecycle with
an empty operation callback, not Send or Retry. Provider binding and native receipt
verification remain mandatory; native Modal verification is not a tar-tree proof.
The old generation gap and immutable artifact provenance survive publication.
Pause/Cancel and unknown-effect Retry fences remain independent. New Retry refuses
an unchanged authoritative blocked effective route; selecting another model does
not repair it, while a healthy selected Connected Machine is not blocked by its
managed home's condition.

After verified restoration, or a current selected Connected Machine projection,
the failure UI offers the existing exact failed-turn Retry as an explicit human
action, subject to its control and unknown-effect fences. Historical failure
classification and the retained recovery operation ID do not hide that action.
Model switching is not offered as a filesystem repair. A post-consent observation
or authorization failure returns only an unknown-outcome envelope, never newly
unauthorized session state or a false rejection. The browser retains its immutable
request, performs read-only status checks, and never resubmits automatically.
A browser whose recovery read is refused with 403 (not the canonical managed-human
cookie session, or no session control) treats the lane as not applicable, like an
unsupported projection: no failed-check notice and no polling, while a
nonstructural failure keeps its ordinary remedies, still fenced by the Retry
endpoint. A browser that retains a consent request never takes that shortcut: a
403 read after consent keeps the fail-closed notice, the retained request, and
read-only status checks.

Every later agent build reads the durable consent receipt and includes its exact
filesystem-discontinuity warning in session instructions. This warning is outside
compactable transcript state and is reconstructed after worker restart. Prior tool
success must not be treated as proof those files still exist. Consent alone does
not claim restore success. Failed/stale public restores and a later loss after
verified recovery remain explicit blockers requiring operator review: a non-null
public recovery also excludes the automatic lanes below, and there is no
automatic re-consent operation.

A fresh exact operator historical-checkpoint authorization may supersede a
`verified` public recovery after a later loss. Under the existing quiescence,
epoch, generation and revision fences, its audit receipt retains the complete
superseded public projection before atomically clearing that projection and
installing the new authorization marker. Permanent public consent receipts and
their warnings remain unchanged; accepted and failed public recoveries are not
superseded. Automatic selection still rejects every non-null public recovery.
Operators must accept the new checkpoint gap explicitly; a previous completed
consent is not authority for a later loss.

Migration `0495_consented_sandbox_recovery.sql` is additive with DB-default-off
consent. Activation is owner-only and follows verified immutable API/control/turn
images and worker templates; see [deployment](deployment.md). Disabling new consent
does not interrupt accepted restoration or exact receipt replay. Finalized consent
receipts are immutable, survive lease churn and permanently require protocol v1
at every attempt INSERT, including `ON CONFLICT` reattachment. Ordinary, recovery,
approval, compaction and continuation claims all use that boundary. Only the
warning-aware worker module opts in, transaction-locally and without leaking its
stamp to later nested claims. Upgrading the DB library alone does not opt in.
Old workers fail closed for affected sessions; rollback after consent requires
compatible workers. Pause/Cancel and settlement remain available. This public gate
does not retrofit operator historical recovery that has no public consent receipt.
No cancellation/reaper protocol changes are included.

### Automatic continuity after a missing managed provider

This is separate from human consent. Before agent construction (including
on-demand sandbox turns), an exact live attempt may decide how a definitively
lost managed sandbox continues, on every backend Opengeni manages (Modal,
Docker, compute and the other hosted providers; not self-hosted or none). A
lost box never dead-ends its sessions:
the decision covers the complete sandbox group at once, including parents,
shared children and members private to another human.

**Loss evidence.** Both lanes need durable proof that this lease lineage's
provider object was definitively lost: the reaper's missing-before-capture
cold commit, an exact warm-instance `NOT_FOUND`, or a failed same-lease
continuity restore (source `continuity_restore`). Each records
`opengeniProviderLoss` on the lease (source, lost epoch and instance, workspace
generation, observation time, stamped provider deadline); cold and warming
rebuilds carry it and a verified warm publication ends it. A failed or reset
replacement box writes provider `not_created` with diagnostic
`replacement_failed` and is never evidence. Rows committed before this release
qualify from their own loss transition's exact shape (the
`provider_not_found_before_workspace_capture` diagnostic, or the lost-instance
shape) or, when a replacement attempt overwrote that record (older code wrote
`missing`, current code `replacement_failed`), from the committed
`sandbox.provider_missing_before_capture` audit for the same lease and unchanged
workspace generation, so stuck sessions recover on their next turn or Retry. A
plain `not_created` (an ordinary drain, operator restore or capture failure)
never revives an older loss. A warming rebuild that fails while it carries a
loss record keeps the loss on the cold lease rather than clearing it into a
clean lease, which used to restart the session on a silent empty workspace. Turn start takes the workspace-control fence only
for a lease with an incomplete archive and a loss-shaped provider record (or a
pending decision), so the ordinary resume of a complete archive stays unlocked. A decision pins the evidence it used. Provider
`unknown`, `creating` or `exists`, an unresolved provider create, an explicit
public or operator authorization in force, or a complete archive (or one at the
workspace generation) is never eligible: an ordinary restore failure stops for
an operator exactly as before. A drain capture that was in flight when the box
vanished (`lateArchiveCapture`) may publish the lost generation only within a
durable one-hour window enforced by `persistDrainSnapshot`; both lanes wait
slightly longer than that window before deciding. Every such deadline is
compared with the database clock, never a host clock.

**Quiescence.** Checked under the exclusive workspace-control fence: no lease
holder, open workspace admission, active retained process, unclosed or
unquiesced attempt, or live pending tool call may exist in ANY member. A pending
call is live while its attempt is open or awaits quiescence, or while its turn is
not terminal; a row stranded by a terminal turn whose attempt settled is not a
writer.

The decision prefers the latest registered CURRENT checkpoint older than the
lost workspace (lane `checkpoint`; singleton or shared): a native Modal
checkpoint on Modal, a verified portable tar checkpoint (which has no native
artifact, so its selection's `artifactId` is `null`) on the other backends. It
records a system-attributed audit, one immutable `sandbox.recovery.automatic`
receipt per member (the deciding attempt is the actor for its own session, the
system recovery subject for the others) and a lease marker. Restore then uses
the existing cold election, native provider binding and artifact checks. Only a
definitive, non-retryable integrity failure of that exact checkpoint's content
(its metadata, bytes or registered artifact) abandons it. A missing archive
object (`archive_object_missing`) or unconfigured archive storage
(`archive_storage_unavailable`) is never definitive, so a bad storage deploy
cannot abandon checkpoints. Any other failed system restore (capacity, a worker
death or reset, a rejected commit, a changed provider binding) is decided
again after a backoff of 1 minute, 5, 15, 60 and 240 minutes; after six attempts
an operator decides and the checkpoint is kept. The lease pins group
membership, route and CURRENT archive while a checkpoint selection is pending;
only verified warm publication releases that pin. Newer filesystem changes can
be unavailable while conversation and external effects remain.

#### Empty-workspace continuity when no checkpoint survives

When the loss leaves no checkpoint Opengeni can restore automatically (no
archive, an unverified archive, a legacy or unregistered descriptor, an invalid
artifact, or a definitive integrity failure of the selected checkpoint), the
decision is lane `fresh_workspace`: continue on a new EMPTY workspace. Because
that is irreversible for the running sandbox, it also needs per-backend proof
that the lost object is really gone:

- Modal: the lost object is past its hard provider lifetime: its stamped
  provider deadline plus a one-hour create grace, or, for rows without one, the
  loss observation plus 24 hours. Opengeni validates the Modal timeout to at
  most 24 hours (Modal's own cap) and never renews it, so no Modal sandbox can
  outlive that bound in any workspace. Staging's 24-hour deadline kills satisfy
  it at loss time.
- Compute: the loss observation itself, because the compute control plane is
  authoritative for its own sandboxes and its deletion is final.
- Docker: a `workspace_absent` proof written when the continuity restore finds
  the workspace gone on the same daemon: the durable ownership receipt names
  that daemon, the daemon reports the exact container missing, and both owned
  host roots are absent (`ENOENT`) while the directory that held them exists,
  so an unmounted volume or another host's filesystem never passes.
- Other hosted providers with a configured hard or renewable lifetime: a
  `provider_lifetime` proof stamped at loss as the observation plus that
  lifetime plus the one-hour create grace.

Without such proof the lane is unavailable (`provider_death_unproven`): a
transient or false `NOT_FOUND` (a misconfigured credential or namespace, or a
host under memory pressure) can at most restore a checkpoint, never empty the
workspace by itself. The session is still not stranded: the lease keeps its
loss, so the public projection offers a person who controls the complete group
Retry or an explicit fresh-workspace consent. This proof needs no provider call
on the turn path. The decision writes
its own audit (`sandbox.fresh_workspace_recovery.authorized`), one immutable
`sandbox.recovery.fresh_workspace` receipt per member naming the loss time and
reason, and a pending lease marker, and retires any late-capture receipt in the
same commit.

This is truthful rather than a silent reset. Every member is told, on every
later agent build, that the previous sandbox was lost at that time, that no
checkpoint exists that Opengeni can restore automatically, that files, clones,
installs and processes from before it are not available in this workspace, and
never to replay operations with unknown outcomes. The next spawner (worker or
API) hydrates nothing, not even a per-session legacy archive, and resumes no
prior provider identity; `beginSandboxRematerialization` refuses under the
marker and `commitWarmingToWarm` accepts only an archive-free publication that
names the exact decision. A failed empty create, a reaper reset, or a drain of
its unpublished box keeps the decision for the next spawner, and spawners refuse
a per-session legacy archive for any session that already holds an
empty-workspace receipt. Human consent and a pending decision are mutually
exclusive. Nothing is deleted: the lost archive fields and checkpoint references
stay on the lease (and are listed in the audit) until ordinary capture rotation
supersedes them, and a later loss of the new box may still select that older
checkpoint with its own warning. Members that join the group while a decision is
pending receive the same receipt on their first turn start.

Retry may admit either lane once the group is quiescent, but does not itself
restore files or replay unknown effects. Nothing re-decides by itself: a timed
wait (restore backoff, provider lifetime, late capture) projects `availableAt`,
the earliest time a Retry or a new message can decide again. It never reopens a turn whose own
pending call has no recorded outcome; the projection then asks for a new
message, whose turn start makes the same decision. Human consent stays
singleton-only: it needs one accountable human for a single session, and the
system lanes already cover shared groups without widening what a person may
accept. Provider loss and both decisions are committed as audit facts before
process-local counters (`opengeni_sandbox_checkpoint_fallback_total` outcomes
`selected`, `selected_shared` and `fresh_workspace`); the reaper rebuilds a
fresh, release-scoped alert inventory from those receipts if a worker exits
after the transaction.

Every agent reconstruction appends the newest decision's warning to session
instructions, after the stable workspace prompt prefix. Maintenance migration
0526 requires warning protocol v2 at attempt claim for every session with an
automatic checkpoint receipt; rolling migration 0548 additionally requires v3
for a session with an empty-workspace receipt, including after lease churn.
Older workers fail closed only for affected sessions. Human-consented recovery
keeps its independent v1 gate.

New Modal sessions persist `/workspace` with `snapshot_directory`: the restored
directory Image layers user files onto the currently selected sandbox environment/base
image instead of replacing the whole machine. Existing serialized sessions keep
their recorded `snapshot_filesystem` or tar mode and remain recoverable.
A deployment that sets `OPENGENI_MODAL_WORKSPACE_PERSISTENCE=tar` keeps every
save in its own object storage: a session whose latest save is a directory
snapshot is restored from it into a tar destination, so that snapshot is the
last one it reads and it never writes another. A box that is still live keeps
the mode it was created in until it is next restored.
A tar save or restore never holds the archive in the worker's or API's memory.
On a save, `tar -c` runs in the box and its stdout streams through Modal's exec
stream into a private disk spool on the worker, hashed and checked member by
member as it arrives; the spool is then uploaded and read back as before. On a
restore, cold restore downloads the object into a verified disk spool (size and
SHA-256 against the descriptor) before any box is created, then streams it into
`tar -x` reading stdin in the new box. Every chunk passes the SDK's tar member
checks before the box sees it and is hashed again, so a spool that changed
after it was verified fails the restore. Symlinks restore as they were saved
(`tar -c` stores them); no member may descend through one or repeat a path, so
a link never redirects a write. A failed hydration logs the cause's class,
code, tar check reason and exit code, never file names or the extractor's
output. The restored tree is then
fingerprinted against the descriptor as before. A provider without these
stream methods reads the verified spool into one buffer and hydrates from it.
Filesystem snapshot recovery boots the exact selected immutable Image directly,
attributes that single destination before verification, and rejects a missing
snapshot without falling back to the base image or an older checkpoint. It does
not create a temporary box and ask SDK hydration to replace it. Directory and tar
archives still hydrate the elected destination. This removes the hidden second
create. Deployment/workspace image pins apply only to new sandbox creates. Turn,
viewer and direct-operation admissions retain a warming, warm or re-armable
draining group's recorded image under the lease row lock; a between-turn repin
neither relabels the existing provider nor requests rotation. The cold successor
election after normal rotation/reaping stamps the then-selected pin. Explicit
required-image changes retain their shared-state conflict behavior; rig-version,
capture, rotation and epoch fences remain enforced.

Migration 0523 adds a durable Modal creation receipt immediately before
the physical `SandboxCreate` RPC. The runtime's `modal-create-session.ts` owns
creation and retains the pinned SDK's public session implementation; its
`modal-create-boundary.ts` hook runs after image/secret preparation and before
provider dispatch. The receipt binds the lease epoch, authenticated provider
namespace, actual app and image IDs, selected archive revision, operation name,
and request digest. SDK retries are disabled for that mutation. Only the matching creator can
attribute an exact returned instance. Until then, failure rollback and both
lease reapers preserve the operation, epoch, and checkpoint; a database trigger
also rejects erasure by older transition paths. Orphan deletion is postponed
while any warming Modal lease lacks a provider identity. The operation name and
tag are created atomically with the provider box; absence from the running-box
inventory cannot prove that creation never happened. A returned instance is
attributed before manifest setup, including after cancellation.

This receipt is a fence, not a provider idempotency or replay guarantee. Losing
the creator and its reply can leave the lease blocked; time, a missing named
running sandbox, and termination of some other sandbox do not unblock it.
Logical-image fallback is allowed after a missing-image preparation failure,
before admission starts, and refused after admission starts. The maintenance
sweep discovers expired unknown operations in bounded batches, including
finished provider instances. It requires the same authenticated namespace and
one exact app, image, operation name and tag match. An atomic tenant/epoch/receipt
comparison attributes that instance without renewing the lease or publishing
the workspace; ordinary holder-fenced draining then owns cleanup. Discovery
absence, ambiguity or provider failure leaves the receipt unresolved. Never
clear it or silently create another sandbox. Cleanup rechecks the persisted
provider namespace before interpreting a missing instance or issuing a stop.
Warm
checkpoint attempts use the configured interval as a hard minimum even after a
new mutation generation; an already-complete generation never calls the
provider again. The zero-holder drain/rotation capture bypasses that interval so
the exact latest generation is durable before teardown. It may also use the
separate `OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS` provider budget so a large
workspace can receive extended recovery headroom without lengthening ordinary
periodic or turn-end finalization. Unset preserves the shared snapshot timeout;
logical turn closure does not let the reaper reclaim the sole holder of an
already-admitted warm capture before its original capture deadline. Otherwise
the sweep could adopt a still-running finalizer's snapshot with the longer drain
budget. This bounded reclamation exception grants no execution or heartbeat
authority; settlement restores ordinary idle grace, and deadline expiry still
permits dead-worker capture recovery.
The worker's holder-liveness loop applies that same bounded physical-retention
rule when heartbeat authority rejects a closed attempt. It does not refresh the
closed holder, renew execution authority, or extend the capture deadline; the
finalizer releases after physical settlement. Epoch replacement and expired
captures still release promptly.
A drain attempt stops waiting for its capture at its drain budget, but the
capture is not abandoned: it keeps reading and can publish late through its
claim's provider-request lineage, after which a retry tears down from that
archive. Inside one worker, a retry of the same lease epoch and instance defers
while an earlier drain capture is still reading, publishing or removing its
spool: it neither replaces that claim nor starts a second capture, so a capture
slower than the retry interval no longer gains another full read and host spool
per retry. Other leases are unaffected, an already published archive still
resumes teardown, a capture that failed releases its claim for a fresh one, and
an entry older than the one-hour capture ceiling stops deferring. The deferral
is per worker: another worker that receives the retry replaces the claim under
the ordinary takeover rules, so each worker runs at most one such capture. Host
spool reads also honour a capture's abort signal in the archive re-read and
inventory verification passes.
Migration 0497 repairs the global Modal orphan inventory for non-bypass migration
owners. Its private backend-PID/transaction read capability opens only inside the
inventory function, preserves cross-tenant warming/warm/draining attribution,
and closes before rows return. Direct runtime table reads remain tenant-scoped;
runtime cannot mint capabilities or gain DML through this repair. Fresh orphan
revalidation still protects matching instances and warming attributions whose
instance is not yet known; inventory read errors skip provider termination.
The append-only migration is rolling and atomic with an unchanged SQL signature.
Provision roles after migrating; never weaken RLS or use a broad owner bypass as
a fallback for an incomplete inventory.
Boot validation requires the larger configured capture budget, the legacy
command stop grace, and two reaper periods to fit strictly inside
provider-deadline rotation headroom even when the
default backend is no longer Modal, because historical Modal leases remain
durable across that rollout. The explicit drain budget is independently
rejected unless reaper dispatch, the full durable capture, and retry handoff fit
inside the caller/DB transition wait ceiling. Process-local configuration is
only the initial observational budget. Once an opted-in acquisition or mutation
waiter first sees a valid durable capture deadline, it may extend its wait once
using PostgreSQL's authoritative remaining `archive_capture_deadline_at` plus
retry-handoff grace, capped by the one-hour lifecycle ceiling. Later expired or
replacement capture claims cannot reset the wait or its grace. This honors an
older child's frozen input during a rolling timeout reduction without letting
repeated failed drain attempts starve a caller. Budget expiry returns the typed
capture fence; it grants no takeover, teardown, or writer admission authority.
Explicit zero-wait probes preserve their immediate fenced result.

Warm and drain capture failures share the bounded classifier in
`apps/worker/src/sandbox-snapshot-diagnostics.ts`. Structured diagnostics retain
an opaque lease key, epoch, closed provider error class/status, and the distinction
between an application capture deadline and a wrapped provider failure. Raw
provider messages, payloads and request IDs remain excluded. Logging failures
cannot replace the original capture failure or prevent exact-claim cleanup;
classification does not change retryability or grant teardown authority.

A rejected drain capture releases only its exact unpublished claim. This also
applies when the provider promise rejects after the local timeout: that detached
path cannot enter teardown, and release wakes waiters so they can re-arm the
intact live instance. The timeout alone never releases ownership. Late success
still publishes under the durable fence; publication or teardown failures retain
ownership, and an older failed callback cannot clear a replacement claim. A
provider-deadline/operator rotation is retained by the DB release operation.
Every fresh claim gets a new provider request ID; replacement attempts of an
uninterrupted claim retain its stored ID. A workflow retry after release and
intervening writes therefore cannot adopt an older snapshot as a newer generation.

Re-arming a draining lease preserves its recorded workspace readiness. A provider
address published during creation does not prove that workspace setup or restore
verification completed. Both holder admission and explicit re-arm keep such a
lease fenced until recovery settles it; they cannot promote recorded `not_ready`
state to warm. Legacy envelopes without a recovery record retain the existing
exact-provider-identity checks.

Modal cleanup waits for the provider's terminal exit result. A stop request
acknowledgement alone cannot settle SDK shutdown, by-ID rescue, or an orphan
sweep. Failed or unavailable exit confirmation propagates to recovery (and is
not reported as an orphan termination); borrowed SDK handles still leave their
provider running. This does not establish the outcome of an unattributed create.

Concurrent routed calls may all discover the same missing provider. Exactly one
observer wins the lease-loss transition; the others receive typed `superseded`
recovery. Each ambiguous operation is invoked at most once and is never replayed
on a replacement backend. In the winning loss transaction, every active
retained process on that exact lease epoch/provider is marked lost, all matching
open admissions are rejected, matching PTYs are closed, and only those process
holders are removed before the epoch advances. Each linked background command
gets its `session.command.finished` event and typed result input in that same
transaction; the transaction takes the session-event prefix (workspace control,
workspace, session) before any blocker or lease row, and only when such a
command exists; if a command was linked in the gap before the blockers were
locked, it rolls back and retries (bounded) rather than lock a session late. Terminal processes and every
other epoch/provider remain untouched. During idle drain, Docker uses a capture-only attachment, not its ordinary
SDK resume. Ordinary resume can restart a missing wrapper on a preserved host
workspace; if capture fails before the new ID is published, repeating that
resume would leak same-identity siblings. The reaper instead requires the current
scoped lease/epoch/capture-claim and writer fence, plus protected SDK ownership
evidence for the native daemon, exact container/session and mount fingerprint,
and canonical root device/inode/UID/GID/mode. A verified exact-live SDK attachment
may mint this evidence; a stopped/missing legacy envelope without it cannot.
The evidence is protected provider state, never authority from a caller's JSON
shape, a temporary path name, a sibling label or NotFound. The drain handle has
no normal execution, viewer, resume, hydration or close surface. Its host reader
compares the opened directory descriptor to that evidence before inventory.
Capture/publication/observation errors remain failures; absence is not archive
completion. Published-capture retries skip recapture only under the existing
claim/CAS. Exact-container teardown does not invoke SDK close. Once the
container is gone it releases the host workspace directory, because the
draining-to-cold commit is archive-only (no docker continuity) and nothing can
re-arm or reuse that root afterwards; without this every cold drain leaked a
whole workspace directory. Immediately before removal it re-proves the same
published capture, the native daemon, the exact container's absence and the
receipt's canonical root identity; it grants the owner u+rwx on read-only
descendant directories (the Go module cache is 0555), never follows symlinks,
and leaves the root's own mode untouched so the receipt still authenticates a
retry. Removal is best effort: a drift or failure retains the directory, logs
and counts `opengeni_sandbox_docker_workspace_release_total{status="retained"}`,
and the lease still commits cold from its published archive. A published-capture
retry that finds the root already absent (crash between release and the cold
commit) completes teardown without recapture, but only when the capture is
published, the daemon matches and the exact container is gone. Other providers
and elected normal cold-continuity owners retain their existing rules.
A drain that commits cold without capturing because the probe or attach
reported the container missing (a mutation still in progress, a capture
takeover, or a NotFound observed while the daemon was unhealthy) never released
the host directory, so the workspace still exists. That cold commit keeps the
lease's Docker continuity receipt (the same one a warm lost instance keeps), the
exact provider state and a pending restore, instead of the archive-only shape
that declared the workspace unrecoverable. The elected next owner restarts a
container on that exact owned directory, or reattaches the one a false NotFound
missed, and the chat continues without consent. Without an owned host root the
commit stays unrecoverable as before.
`bun run dev:clean` likewise removes the SDK workspace directories of the
sandbox containers it force-removes (its database is deleted with them);
plain `dev:down` keeps them for continuity.

During idle drain, a resumable cloud box
is deleted only after a verified workspace capture is durably folded onto the
fenced lease. Definitive `NOT_FOUND` before capture preserves any existing
archive or records typed unrecoverable truth when no durable revision exists.

An older deployment may have committed the cold/advanced-epoch transition
before settling the exact lost-provider blocker rows. The exceptional operator
path is blocker-first: one DB-only, repeatable-read/read-only preview binds the
full account/workspace/session/group, lease/epoch/provider/route,
workspace/archive/verification tuple, fresh externally supplied provider-object
observation, and every process/admission/PTY/holder/interruption identity into a
`clrp1:` receipt. Unknown, incomplete, possible-writer, or mismatched truth
blocks. Apply accepts only that exact reviewed receipt, re-previews before and
under row locks, and settles the same narrow rows as the automatic loss
transaction, including linked command events and inputs. It never calls a provider, changes epoch/archive/recovery truth,
writes `/workspace`, or replays an ambiguous operation. The exact runbook is in
[`deployment.md`](deployment.md#cold-lost-provider-blocker-reconciliation).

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
checkpoint around a running background command (below).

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
live hints rather than command-state authority. While they arrive, a wait
rechecks durable command state (reauthorizing) after one second and then every
ten, and at once when the event bus reports a gap in its delivery; without live
events it rechecks once a second. So every path that settles a command must
publish its committed finish event, those for a lost sandbox included. The
output is read once at the end, after another authorization. For a command of the turn's own sandbox, the worker first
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

### Modal retained-command observation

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
[October 2 recovery audit](design/modal-recovery-assurance-2026-10-02.md) for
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

**Idle browsers and desktops.** A BrowserSession or ComputerSession holds its
box through a non-expiring interaction holder, so before migration 0705 an
open browser or desktop that nobody used kept its Modal box warm until the
provider deadline. They now follow the general idle grace
(`OPENGENI_SANDBOX_IDLE_GRACE_MS`, default one minute, never under one minute);
there is no separate window.

Activity is deliberate and durable: the newest of the interaction holder's
`last_heartbeat_at` and the resource's `last_used_at` and
`controller_heartbeat_at`. Every controller request moves all three: an agent
tool call, a person's input, and the live view's 2 s poll and 30 s heartbeat.
The live view polls and heartbeats only while its page is visible, so a hidden
tab or a closed view stops counting within seconds, and a view that stopped
heartbeating never keeps the box. An in-flight lifecycle operation (create,
suspend, resume, end) counts as use. A pending intervention waiting for a
person does not: a wait is not use, as for commands below. Known limit: a
visible tab left open on an unattended screen keeps polling and keeps the box
warm, as a visible terminal tab does.

The reaper lists warm Modal leases held only by interaction and process
holders, with no requested rotation, capture, enrolled containment or reaper
hold, whose interaction resources and holder set have all been unused for the
grace (`list_idle_interaction_leases`, migration 0705). Exact release
(`releaseIdleInteractionHolders`) re-checks under the workspace control fence
and the lease -> holder -> operation -> resource row locks, which controller
requests also take before touching their resource, and applies the general
idle rule to the whole sandbox group (no open turn, attempt, quiescence or
recent turn finish; a wait is not use). It is all or nothing per box: one
browser or desktop in use keeps all of them.

- A checkpoint-capable browser (private checkpoint) is saved through the
  system browser checkpoint that the provider deadline uses, with an `idle`
  reason: the release prepares its `suspend` operation (actor
  `system:sandbox-idle`, operation id derived from `browser-idle.v1`, lease
  epoch, instance and controller generation), and the browser checkpoint sweep
  captures the encrypted profile, commits the suspension, removes the local
  profile and releases the holder in one transaction. The orphan sweep keeps
  the holder of that exact saved generation until cleanup; if the box goes
  away first, the reaper clears only the stale controller binding
  (`list_orphaned_idle_browser_checkpoints`) so the saved profile resumes. Only
  a tenant-scoped caller may prepare an idle save. A save that fails
  returns the browser to `active`; the next idle decision releases it without
  a second attempt. When the controller answers that it no longer has the
  browser (404 `resource_not_found`, "browser session not found" or "browser
  session is not active"), an idle or provider-deadline save ends it as `lost`
  with failure code `controller_resource_missing`, as a person's suspend does,
  and the orphan sweep releases its holder on its next pass. Back to `active`,
  its holder would keep the box until the provider deadline and block the
  mandatory deadline save.
- Desktops, ephemeral browsers, browsers that cannot be saved, and every
  browser when the worker cannot save profiles (no object storage, delegation
  secret or environments key) become `lost` with failure code `idle_released`
  and their holders are deleted. The UI says the browser or desktop stopped
  after it went unused.

When the last holder leaves, the lease drains immediately (the grace already
elapsed): the ordinary drain saves `/workspace` and stops the box, and the next
turn or viewer restores it (about 5 s at p50 on staging). A box left with only
legacy retained commands goes to idle command containment. A saved browser
resumes on demand, from the person or the agent; when the desktop it was shown
in has stopped, resume clears the link (`linked_computer_session_id`) and
restores it as an ordinary browser. `opengeni_sandbox_idle_interaction_release_total{outcome}`
counts inspections (`checkpointing` when browser saves were prepared,
`released` when holders were released without a save, `not_eligible`,
`inspection_failed`). A person returning exactly as the box is being released
may see the browser `suspending`, then resume it.

**Boxes held only by viewers.** A viewer holder (an open session page using
the desktop, terminal or files plane) keeps its box warm for as long as its
heartbeats arrive. Admission already refuses a viewer that would warm one more
viewer-only box beyond `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE`
or the plan tier's limits ([deployment](deployment.md)), but a box a turn,
process or readiness hold kept warm becomes viewer-only when that holder
leaves, and nothing ended a viewer-only hold. The sandbox reaper therefore
applies two bounds after admission. Both apply only to warm boxes whose every
holder is a viewer, with no turn holder and no session of the sandbox group
with open work (`queued`, `running`, `requires_action`, `recovering`,
`waiting_capacity`). A box with a turn, process, Browser/ComputerSession or
direct operation is never counted or drained by them. Compute and selfhosted
boxes are exempt, and so is every box of an organization in the `embedded`
(host-provisioned) or `enterprise` plan tier ([deployment](deployment.md)),
whose host may hold viewers without reporting interaction.

- Idle drain (`OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS`, default 30 minutes, `0`
  disables). The server bounds the hold by what it observes: the viewers'
  attach times and turns created or finished in the box's sessions. The web
  client may extend it by reporting, on every attach and heartbeat, how long
  ago the person last used the page (`lastInteractionAgeMs`: pointer,
  keyboard, wheel, touch, window focus or the page becoming visible); the API
  keeps the newest as the holder's `last_interaction_at`. Only a person's own
  signed-in session can report it: the API ignores the field from an API key
  (workspace, organization or personal), a delegated or service caller, so
  such a viewer is bounded by what the server observes. A viewer's activity
  is its last reported interaction, otherwise its attach time; a box's
  activity is the newest of its viewers' activity and its sessions' turns.
  When nothing happened for the window, the reaper deletes the viewer
  holders, records the release (`sandbox_leases.viewer_idle_drained_at`) and
  moves the lease to draining with the ordinary idle grace, so the workspace
  is saved and the box stops as when the last tab closes. The page's next
  heartbeat answers `alive: false`. For one more idle window after the
  release, a person-facing viewer attach to that box that reports no
  interaction after the release, while the session had no turn or open work
  since, is refused with 429 (`details.viewerRefusal: "viewer_idle"`), so an
  unattended page or an old client re-attaching on its own cannot reset the
  idle clock at once. After that window any attach is admitted, so a person
  returning on an older client, or someone else, can warm the box. A page
  that knows the window (`viewerIdleDrainMs` on the attach response) waits for
  the person's next interaction and then re-attaches, which is admitted and
  resumes the box; the record is cleared.
- Over-limit drain. The reaper counts the boxes still warm per workspace
  (`OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE`) and per
  organization across its workspaces (the plan tier's
  `viewerOnlyBoxesPerOrganization`, or `pro`'s for a Free or plan-less
  organization that has paid) and, over either limit, drains the least
  recently active boxes, but only boxes nobody has used for at least five
  minutes; a box in active use is never evicted, and admission keeps new
  boxes within the limits.

Sessions with open work are an intentional exception: while a session is
`queued`, `requires_action`, `waiting_capacity` or otherwise open, a person or
the agent may still act, so its viewer-held box is neither drained nor counted.

Every decision is rechecked under the lease lock on the database clock, so a
viewer that reported interaction, an attach or a turn after the reaper's read
keeps the box. Idle drains run before the limits are applied to the boxes
still warm. Drains log `sandbox reaper: drained viewer-only box` with the
reason, inactivity and whether the client reported interaction, and count
`opengeni_sandbox_viewer_only_drains_total{reason}` (`viewer_idle`,
`viewer_workspace_limit`, `viewer_organization_limit`).

**Browsers and desktops on a retired instance.** A browser or desktop
controller runs inside one exact provider instance (`placement_instance_id`),
and nothing rebinds it to a successor. When its lease no longer runs that
instance (the provider reported it missing, a drain or rotation retired it, or
a replacement box was created) the controller is gone: it can no longer
heartbeat, act or end there. Before migration 0883 such a resource stayed
`active` and its interaction holder kept every later box of the sandbox warm,
on every provider. The interaction reaper (`reap_stale_interaction_transitions`)
now closes a live browser or desktop bound to an instance its lease no longer
runs: prepared operations fail, dispatched ones settle `outcome_unknown`, the
resource becomes `lost` with failure code `placement_instance_lost`, and its
controller binding is cleared. The orphan sweep in the same transaction
deletes its holder, so the lease drains by the ordinary idle rule. A resource
on the lease's current instance, or not yet bound to one, is untouched; age is
never the criterion.

**Full browser controllers.** One browser controller runs per workspace and
placement (a Connected Machine or a box). Its browser limit defaults to half
of the machine's memory (or the tightest memory limit on the controller's own
cgroup or any of its ancestors, cgroup v1 or v2, when lower; each hierarchy is
found through `/proc/self/mountinfo`, so a mount of a non-root cgroup or at
another mount point is read correctly) at
300 MiB per browser, about the p90 resident size of live agent browsers, and
never under 8: 27 browsers on 16 GiB, 81 on 48 GiB, 147 on 86 GiB.
`OPENGENI_BROWSERD_MAX_SESSIONS` overrides it. When a create reaches a full
controller, the API saves the least recently used checkpoint-capable browser
on that same controller instance that has been unused for at least five
minutes and has no lifecycle operation in flight, through the same private
checkpoint as an explicit suspend (actor `system:browser-capacity`), then
retries the create once under its own operation. The candidate is claimed
under its row lock: the save is prepared only while the browser is still
active on the same controller instance and generation, still unused since the
cutoff, and free of other lifecycle operations; a browser that was used, saved
or changed meanwhile is skipped, and a browser some other request already
saved never counts as capacity this create freed. Signing the state upload and
provisioning the controller happen before the save is dispatched, so a failure
there returns the candidate to active instead of stranding it in
`suspending`. Up to three candidates are tried; when none can be saved, the
create fails with the controller's `capacity_exhausted` error as before.
Nothing happens below the limit. The saved browser resumes from its working
copy on its next open; a resume that reaches a full controller makes room the
same way, once, without saving the browser being resumed.

Downloads kept when a browser is saved (by capacity, an explicit suspend or a
deadline checkpoint) follow the browser's chat, whoever's request stops it:
a private chat's downloads become files private to that chat's owner, and a
shared chat's become workspace files. The owner is read with system authority
from the chat that created the browser, since a capacity save may come from a
person who cannot see that private chat; the read only decides file
ownership. Keeping downloads runs inside the save's heartbeat, so slow exports
never let the transition expire before capture. Listing and saving kept
downloads read them as the chat's owner only after the request is authorized
for that chat, and nobody is charged for the capacity save's kept downloads.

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

A successful first-party `wait_for_input` is an enforced production-runtime
boundary, not a request for the model to volunteer a final answer. The trusted
tool transport records acceptance in attempt-local control state; after the
tool batch settles, the runner returns without another model step. Canonical
tool receipts and parallel sibling results remain in history and the worker
uses ordinary turn settlement. Codemode shares the same trusted acceptance
state; stdout and third-party lookalike tools cannot request a yield. Failed
wait calls do not yield. Repeated accepted waits in the same logical turn keep
the first deadline and reason rather than renewing the wait, including across
attempt recovery. Acceptance is coordinated with provider dispatch and sealed
before terminal settlement. Calls racing an already-sealed dispatch are rejected
before the remote wait mutation. Only an actual runner yield suppresses a final
assistant message, never late acceptance alone. Failure settlement closes new
wait admission without waiting for stalled calls; already-running mutations
remain subject to durable attempt fencing. Compaction recovery may start a new
stream generation, but old callbacks cannot control its admission and pending
or accepted waits are retained across the retry. Durable input/deadline
arbitration remains in the existing session wait transaction and workflow;
this does not resume a paused session.

A yielded turn settles with an empty `turn.completed.output`: the wait, not an
answer, ended it. When a human or API message started the turn (`source` `user`
or `api`), settlement also records the turn's latest completed assistant
message as `turn.completed.payload.reply`, for example a status answer given
before waiting again on work in flight. That answer shares its model response
with the `wait_for_input` call, so it streams as commentary; the recorded reply
makes it unread-worthy and lets Slack post it without relabelling the stored
history item or its provider-declared `phase`. A reply is not a result: child
result joins still read `output`. The source alone does not decide it, because
every session's first turn is `user`. Turns that machine input started record
none, and neither does a turn whose initiator context carries agent provenance
(`via`: a child an agent spawned, or an agent's API call) or the first turn of
a session a worker-owned producer created (the `scheduler`, an
`automation:<trigger>` or `site-auth-maintenance` service). The message the
settling activity completed last is the reply; an activity that resumed the
turn after an approval, a human-input answer or a recovery and completed none
reads the turn's newest current durable `agent.message.completed` instead.

A turn answers once, however its attempts end. An attempt commits its answer
(the assistant message in conversation history and the shown
`agent.message.completed`) before it settles the turn, so a Pause, a lost
lease, a worker death or a database restart in between leaves a recovering
turn that has already answered. Its next attempt checks this at claim
(`readCommittedTurnFinalAnswer`): when the turn's newest history item is a
non-empty assistant message and the same text is the turn's newest current
message, the attempt settles the turn `completed` with that text as `output`
and does not call the model. A turn whose answer did not commit, whose
conversation went on after it (a tool call, a steer), a compaction turn and an
approval or human-input resume run as before. A shown answer is always in
history: a response's `agent.message.completed` commits with its usage, and
when the response is a reply its history items commit in that same
transaction, although the SDK adds them to its own history only after it. A
reply is a response of only messages, reasoning and calls the provider ran
and settled in the response (web search, image generation): such a call
carries its own result, so there is nothing to pair, and its
`agent.toolCall.created` commits in the same transaction too. A generated
image is retained when its call is read, before that transaction writes its
history row. Until the SDK holds the items, every later checkpoint of the
attempt reads history with them (`TurnHistorySink`), so the durable prefix and
positions stay those the SDK reaches. A response with a call of ours commits
its history as before, with the call's result; a hosted call still awaiting
a response (an MCP approval request) commits at the next checkpoint. Every
final-answer write is also
deduplicated under the session lock that timeline appends take
(`withoutRepeatedTurnFinalAnswersTx`, in turn-attempt appends and settlement):
an `agent.message.completed` that is not commentary and repeats the text of the
turn's newest current message, itself a final answer with no `user.message`
after it, is dropped, so a write retried after its commit acknowledgement was
lost or a settlement copy of a streamed answer is not shown twice. A worker
without this check behaves as before, so old and new workers can run side by
side.

`wait_for_input` also takes an optional `reply` argument: the agent's complete
message for the person, exactly as written. Text a model writes just before a
tool call is not always delivered verbatim (Claude Opus 5.5 and Sonnet 5.5
return a longer note there as a progress-update thinking block whose readable
text is only Anthropic's summary, see [model providers](./model-providers.md)),
but a tool argument always is. When the accepted wait carries a `reply`,
the worker publishes it durably before the first tool result it records after
the wait was accepted (after that response's own text), as an
`agent.message.completed` with `phase` `final_answer` and `messageId`
`wait_for_input:reply:<attempt id>`, whoever started the turn, unless it equals the turn's
latest message. An approval pause or a retried activity therefore does not lose
it (the agents SDK streams an executed tool's output item on an approval
interruption too), and settlement publishes it only if that did not happen. For a turn that a
human or API message started, it is also
`turn.completed.payload.reply`, ahead of the latest message; a resumed
activity finds it as the turn's newest durable message. The first accepted
wait's reply in an attempt wins; a resumed attempt that accepts another wait
publishes its reply as a separate message. The API tool itself ignores `reply`: only the turn worker's
model tool path shows it, so a `wait_for_input` a Code Mode script calls does
not show its `reply`.

Teardown preserves that authority. Session-tree deletion locks and refuses any
`running` or `stopping` command before cascading session-owned rows. Workspace
deletion takes a separate transaction-scoped background-command advisory prefix
before parent rows; adoption takes the matching shared prefix for both the
owning workspace and a distinct physical control workspace. Active target or
origin references return a typed blocker. Settled cross-workspace origin history
is pruned only at the final successful source-workspace deletion boundary, in
the same transaction as the cascade; a deletion attempt blocked later by leases
or other durable owners leaves that history intact.

Capture preflight and archive fold block on every unsettled admission and live
direct/process holder in the closed write set. Publication is complete only when
that set is proven closed and `archive_generation === workspace_generation`.

**Warm checkpoints run around background commands.** A retained
background command keeps its process holder and parent admission until exit or
loss proof, which for a server or a long benchmark can be the box's whole
provider lifetime. Treating those as in-flight writers can prevent warm
checkpoints for that entire interval, leaving later changes without a recovery
point if the provider instance is lost.
When the provider capture is a point-in-time image of a paused box (Modal native
filesystem or directory snapshots), a warm (turn heartbeat or turn-end) capture
therefore excludes exactly the process holders and parent admissions of active
retained processes, supervised or not, on the same lease epoch and provider
instance.
Modal pauses the whole box while it snapshots, so such a command is frozen during
the read, but a file it was in the middle of writing can be saved half-written;
that trade-off is deliberate, because a possibly torn file beats losing everything
since the last capture. Tar-style captures read files one by one from a running
box and keep every command as a blocker. The same warm point-in-time capture
also runs around viewer and interaction holders (a desktop or terminal tab, a
browser or computer controller): their tunnels can write `/workspace` without a
generation admission and they never release on the capture's schedule, so
waiting for them starved every checkpoint for as long as a tab stayed open.
Warm Modal tar checkpoints also run around browser and computer interactions,
but **not** around viewers or commands. Both the live session and locked lease
must specify tar. A controller can stay open for the entire life of a box.
The ordinary fingerprint checks reject detected changes during the read, but
a stable partial download can still be saved. This is a recovery point only:
publish one generation behind, keep the untracked writer stamp and retry at
the normal interval. Never use this exception to drain or terminate a box.

Object-backed Modal tar streams register a physical reader on the exact lease
epoch, separately from the claim that authorizes publication. The worker renews
it every 15 seconds through upload and publication. A timed-out wait is not a
dead reader: another worker must not start a duplicate transfer. If the worker
dies, the marker expires after 60 seconds without renewal and the existing
takeover checks apply. Renewals stop at the hard capture bound.

A request willing to wait can instead revoke an ordinary, unpublished read
under the admission lock. This also lets a resumable idle drain re-arm. The
old reader may finish, but cannot publish over that work or stop the box.
Probes, native snapshots, reduced saves, scheduled rotations, group teardown
and already published drains keep their existing fences.

Every other holder (direct request, sibling turn, any other process), every
in-flight request (including a command's own stdin write) still blocks. A
supervised command allows only this warm concurrent capture: migration 0685
narrows its lease guard to exactly the claim marked concurrent and the warm
fold one generation behind, so no drain, enrollment or termination can follow
without its receipt.

A claim taken while such a command, viewer or interaction was attached records
itself in `archive_capture_concurrent_capture_id` (migration 0659). No new process
or admission can appear while a claim is held, so this is exactly the condition
under which the snapshot may miss later writes. Because viewer writes do not move
the generation, a complete archive is not proof of a clean box while a viewer or
interaction is attached: the claim returns `clean` (no capture) only when the
archive is complete and no such writer is attached. Only the warm publication may publish
such a claim, and it records the archive one generation behind the workspace
(`archive_generation = workspace_generation - 1`): the checkpoint is a real
recovery point but never complete, so periodic captures continue at the
configured interval, and a restore after provider loss takes the ordinary
checkpoint-continuity lane with its discontinuity warning instead of claiming the
newest files. A draining publication refuses it (the claim is released and the
drain recaptures the now-quiet box), a drain takeover requests a fresh provider
snapshot instead of replaying it, and a provider loss never records it for late
adoption. Drain capture is otherwise unchanged: it captures the final state and
terminates the box, and only enrolled contained commands are excluded there.
**Boxes no turn holds are checkpointed too.** Turn heartbeat and turn-end
captures only run while a turn is open. Between turns a box stays warm for as
long as something else holds it: an open desktop or terminal viewer, a browser or
computer controller, or a running background command (a server, a build, or a
command the agent waits on with `wait_for_input`). Such a box is neither drainable
nor captured by a turn, so before this change it went uncaptured until the
provider deadline's mandatory save. The same reaper tick that starts the drain
inventory now also starts `sandboxIdleCheckpointSweepWorkflow` (fixed id
`opengeni-sandbox-idle-checkpoints-v1`) on the lifecycle queue. It is a separate
workflow type so the drain workflow's command history does not change across a
rolling deploy. Its DB-only inventory
(`opengeni_private.list_idle_checkpoint_candidates`, migrations 0680 and 1997)
lists warm Modal boxes where:

- at least one holder keeps the box warm (a zero-holder box belongs to its drain),
  no turn holds it, and for tar every holder is an interaction. For native
  snapshots every holder is a viewer, an interaction, or the
  process holder of an active retained process (supervised or not) on the exact lease
  epoch and instance (a direct request or any other process holder blocks);
- no rotation or operator hold is set and no unobservable command drain is open
  (an active supervised process no longer excludes the box, migration 0685);
- the workspace is dirty: `archive_generation` is null or behind
  `workspace_generation`, or `untracked_writer_since` is set;
- no capture and no idle checkpoint attempt (`idle_checkpoint_attempted_at`)
  happened within `sandboxSnapshotIntervalMs`, the same interval that paces turn
  heartbeats. The child stamps its attempt before it does anything else, so a
  box whose claim is refused (an open request, a fenced lease) waits one interval
  instead of being relisted on every tick; the least recently tried boxes are
  listed first.

`untracked_writer_since` records the first time a viewer or interaction holder
was attached since the last successful capture. Lease recompute sets it whenever
such a holder is present and keeps the oldest value; only a capture that did not
run around writers (or a new lease epoch) clears it. A tab opened and closed
between two captures therefore still marks the box dirty, where checking only the
currently attached holders missed it, and the warm-snapshot short circuit
(`leaseMayHaveUntrackedWriters`) honours the same stamp.

When a runnable successor can take the box, turn end defers the ordinary warm
checkpoint. If release exhausts its retries, the worker attempts that checkpoint
before propagating the release error. The same holder, epoch, interval and
writer checks apply. A release that committed despite a lost acknowledgement
does not authorize a new read by the former holder.

The snapshot interval sets the retry cadence, not a guarantee: a blocking
writer or a failed integrity check can delay a save. A turn owns it while it holds the box; the
idle sweep owns it otherwise; a zero-holder box is captured by its drain within
the idle grace. Each listed box gets one child per exact lease epoch
(`sandbox-idle-checkpoint:<workspace>:<group>:<epoch>`), so a sweep that finds
the previous child still running coalesces into it. The child resumes the exact
box by id, never restoring or replacing it, and runs the ordinary warm checkpoint
with an idle owner. In the embedded (single-process) worker the reaper starts
the same children in the background, keyed by the same id, so a slow capture
never blocks the reaper tick. `claimWorkspaceArchiveCapture` with
`idleCheckpoint: true` expects zero turn holders and at least one holder, runs around the same holders and parent admissions as
a warm turn capture, and refuses if any other holder or open request exists.
It also rechecks active operator holds and requested rotation under that same
lease row lock, so a preservation or rotation decision made after inventory
fences the idle child. A turn's mandatory rotation checkpoint remains allowed.
Publication lands one generation behind the workspace whenever a writer was
attached, as above. A clean box, a box no longer warm on that epoch and
instance, and any unsupported capture policy are skipped without a
snapshot. A warm claim whose owner died is left alone until its deadline, and is
then released only if it is unpublished, takeover-safe and no turn holds the
box, so the idle child can recapture it. While a writer stays attached the box
is recaptured once per interval even if nothing changed, because nothing records
whether a tunnel or command wrote.

A warm checkpoint attempt that cannot start increments
`opengeni_workspace_capture_skipped_total{backend,reason}` (once per blocked
attempt, which is every heartbeat while it stays blocked); an attempt that is not
due yet, or whose archive already covers the generation, is not counted.
Admission, ordinary settlement, and yielded-process promotion acquire the
canonical workspace/session/attempt-or-process prefix before the admission and
lease rows. A provider-terminal settlement retries only its idempotent database
transaction on PostgreSQL deadlock/serialization failure; it never reissues the
provider operation. This prevents one parallel completed command and one yielded
command from deadlocking, rolling back one settlement, and freezing checkpoint
capture behind an admission that is no longer physically running.
Late, concurrent, or replayed requests either remain blockers or are admitted
into a successor generation; no admitted operation is replayed after provider
rejection, provider loss, or a failed acceptance fence.

Terminal execution follows the same physical boundary. `terminalExec` does not
return a yielded process: success always carries a numeric `exitCode` and
`running: false`. Timeout or a non-timeout failure after yield first drains the
exact process group and settles retained authority; timeout cannot return while
the process or its durable admission remains live. PTY open returns only after
durable promotion and persistence of its exact process identity, and PTY close
leaves metadata open until exact exit/loss proof exists.

Migration `0117_sandbox_recovery_generations.sql` activates this protocol as a
one-way maintenance cutover. Stop all old API, control-worker, and turn-worker
writers first. A live `opengeni_app` session rejects activation with SQLSTATE
`55000` and the transaction rolls back cleanly. Application/image rollback to an
old writer is permitted only before activation; after activation no old writer
may restart, because there is no mixed-version or down-migration path.

**Worker restarts are survivable.** A draining turn worker (a deploy or
rollout restart delivers SIGTERM) stops polling at once and lets in-flight
turns finish naturally for its shutdown grace (default 90 seconds,
`OPENGENI_TURN_WORKER_SHUTDOWN_GRACE_MS`); those turns complete normally. For a
turn that outlasts the grace, Temporal or the Postgres turn runner cancels the activity with reason
`WORKER_SHUTDOWN`; the activity checkpoints conversation truth and the sandbox
envelope, closes the exact attempt as recoverable, and leaves the same logical
turn in `recovering`. The handoff does not depend on the run noticing the
cancellation: a run still parked a few seconds later, in a wait that never
observes cancellation (an unanswered machine or provider call), is abandoned
and the attempt is settled and finalized as the same `worker_shutdown`
handoff inside the force-stop window; the abandoned run is fenced by the
closed attempt and ends with the process. A turn whose worker died anyway is
closed `lease_lost_recoverable` after the heartbeat timeout, and its
subscription lease stops holding the turn at that closure, so the redispatched
attempt is not refused as busy until the lease TTL runs out. It never creates
a human queue row or synthetic user message. Any in-flight side-effecting tool
call is durably closed with an
explicit `interrupted / outcome unknown` result before the next attempt can
run; this includes Codemode calls, whose operation is journaled before dispatch
and whose execution-start marker prevents replay after the side-effect boundary.
A late result is retained only as rejected evidence. The workflow then
creates a fresh attempt for that same turn on a healthy worker and reconstructs
model input from durable model history and tool-call lineage. At most the
single in-flight model step is lost, the same bound as a crash. This is an
explicit checkpoint/resume, not an automatic Temporal retry. A newer control
revision, terminal state, or successor attempt wins instead of being
overwritten.

Polling can end at force time while cancellation is still committing. In that
case the worker reports a force stop and keeps shared connections available
for pending activities through the remainder of the original exit budget.
The standalone host exits at its deadline even if those writes never return;
only durable settlement or fenced recovery can resolve such a dispatch.

The shared worker process owns its own fatality policy. The pinned Agents SDK
is patched so its MCP lifecycle queue settles every submitted command even when
an internal error value is hostile, and its tracing provider does not register
process-global `unhandledRejection` termination behavior. No SDK background
promise may escape into the process boundary. The worker listener remains an
observational last resort; a genuinely unhealthy worker stops polling and uses
the normal drain path rather than letting a dependency call `process.exit(1)`.

An active-route filesystem-root change uses the same durable same-logical-turn
boundary. A machine-primary attempt never pre-leases home. Clearing its pointer
to managed home emits `home_unavailable_this_turn`; swapping to a route whose
manifest root differs, or reconnecting the selected machine under a different
effective Hello root, emits `workspace_root_changed_this_turn` before another
provider operation is dispatched. Failure settlement durably reconciles
completed model/tool truth, closes only the unresolved tool suffix, records
`sandbox_route_transition`, and returns `recovering`. The next attempt starts
from the committed pointer and binds one exact root for its lifetime. There is
no new user message, per-turn machine cwd query, silent fallback, path
reinterpretation, or blind replay of an ambiguous operation.

The turn-start route itself is decided only from facts that were actually
read. The active pointer and the sandbox row it names are read before any box
is touched; a failed read is retried briefly and then fails the attempt into
the exact-attempt database recovery lane. It is never read as "no machine",
so a chat whose pointer names a Connected Machine never starts setup,
credential seeding or file downloads on its managed home because a read failed
(for example while connections are re-established after a redeploy). Only a
genuinely absent or structurally unestablishable target is reset to home,
under the epoch fence and with a visible `session.route.reconciled` event.

The same boundary recognizes the home resolver's typed
`RoutingBackendRecoveryRequiredError` only for `resolve_home_backend` with
`pending` or `superseded` recovery, before the requested provider operation
is dispatched. Completed peer-tool receipts remain durable. A post-dispatch
error, unresolved mutation, or incomplete/unreadable cause graph does not gain
this recovery authority.

A sandboxless attempt uses a plain Agent whose native capabilities cannot be
added in place. If an authorized attachment commits an active machine pointer,
the next provider-dispatch barrier first persists the complete preceding tool
batch, then emits `native_capabilities_changed_this_attempt`. The same route
recovery boundary rebuilds the agent from the committed route in a fresh attempt
of the existing logical turn. Completed attachment and peer-tool receipts are
not replayed; normal attempt authority and machine establishment checks still
apply. Native-capable attempts and deployments with routing disabled do not
perform this additional pointer check.

The Agents SDK checks a live provided session's manifest against the agent's
once per SDK run, at run start. One attempt can start several runs (after
in-turn compaction, a final-reply nudge or a withdrawn handover), and a swap or
home rebound between them leaves the attempt's agent built for the previous
route. The pinned SDK is patched so a different declared environment never
refuses a run: a provided session keeps the environment it was started with
(the SDK never applied an environment delta to one), and Opengeni's manifest
environment holds only deployment constants. The SDK's other run-start
refusals (root, users, groups, mounts, existing entries) carry the code
`provided_session_manifest_refused`. When one refuses a later run of the
attempt on a real backend other than the attempt's baseline (the first real
box it reached), the session moved under the attempt: the stream loop raises
`provided_session_changed_this_attempt` and the route recovery boundary
continues the same logical turn in a fresh attempt built for the committed
route. The move is proven by the backend object the check reads, not by run
count: before a lazy turn's first operation the routing proxy answers from a
placeholder whose manifest is the agent's own, so that check passes vacuously
and proves nothing about the box. Such an attempt's baseline is therefore the
first box its routing proxy resolves, which covers a lazy turn that provisions
its home box and moves to a Connected Machine within its first run. A refusal
of a first run, or on the baseline (even after the session moved away and
back), is the agent's own conflict with the box and still fails the turn. A
fresh attempt's baseline is the committed route, so each recovery needs a new
move and a fresh attempt never repeats it. A root that differs after a move to
a Connected Machine is already a route fence of its own
(`workspace_root_changed_this_turn`).

Approval-gated MCP execution has an additional provider-side-effect fence.
Connection-backed actions and legacy per-session MCP servers configured with
`requireApproval` both create a durable action request keyed by the logical turn
and approval id before invocation. Argument-sensitive prepare, begin, and
completion for both classes are owned by the canonical attempt gateway used by
model MCP and Codemode; an approval-wrapped MCP adapter without that exact
attempt gateway fails before provider execution. Dedicated GitHub and Google Drive adapters classify
provider outcomes but do not register a second policy lifecycle. The approved
transition admits the provider once; a replay after execution started is recorded
as outcome-unknown, and a replay after completion is rejected as already executed.
Recovery may therefore re-enter the SDK approval step without issuing the MCP
request again.

The Codemode dispatcher renews its operation claim during gateway preparation,
not only after the execution marker. Its visible `agent.toolCall.created` event
uses a deterministic per-operation client event id, so reclaiming an expired
pre-execution claim reuses one durable timeline entry before the replacement
claimant crosses the execution boundary. During a rolling upgrade it also
recognizes the exact unkeyed event written by a predecessor worker.

Root-task-tree note tools follow that same no-ambiguous-replay boundary. Their
operation receipts bind the exact accepted turn, attempt, execution generation,
root tree, and input. The same attempt/input may replay its durable receipt, but
a recovered successor attempt cannot claim or reissue the predecessor's
operation UUID. Notes remain an explicit retrieval surface and are never
composed into recovery history or ordinary prompts. See
[`company-brain-write-routing.md`](company-brain-write-routing.md).

Task-tree authority locks root and addressed sessions in UUID order with
`FOR NO KEY UPDATE`: sibling mutations still serialize, but foreign-key
`KEY SHARE` checks can proceed while child activity finalization holds the
workspace activity counter. Exact turn/attempt and visibility fences remain
unchanged (`0542_task_note_root_lock_mode.sql`).

Resource-based turn workers use that exact graceful path only as emergency
memory protection. Temporal's cgroup-aware slot tuner closes new admission at
`OPENGENI_TURN_WORKER_TARGET_MEMORY_USAGE`; reaching that target is ordinary
backpressure and does not restart a worker. An admitted long-running turn can
still retain native or external memory afterward. After each terminal model
response is durably reconciled into exact conversation truth, the worker
schedules one process-wide forced GC on a later task when the JavaScript heap,
which in Bun includes external memory, has reached 512 MiB and has grown by a
quarter since the last such collection: most of a busy worker's heap is live
chats, and walking it again before then frees almost nothing. Concurrent
response checkpoints coalesce, and collection runs at most once per 30 seconds.
This does not trim history, recycle the worker, or restart an activity: active
turns and all exact context they still own remain strongly reachable while
completed request serialization and stream buffers can be reclaimed. The worker
also samples the most pressured finite process cgroup or ancestor, falling back to whole-host
`MemAvailable` only without a finite cgroup. Process RSS pressure receives a
bounded asynchronous GC opportunity first. Only if the authoritative scope
stays at or above the separate
`OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE`
for `OPENGENI_TURN_WORKER_MEMORY_GUARD_SUSTAIN_MS`, the worker stops polling via
its ordinary lifecycle drain; the sampling cadence is
`OPENGENI_TURN_WORKER_MEMORY_GUARD_INTERVAL_MS`. This is neither an activity
timeout nor a hard kill: conversation truth, pending side-effect receipts, and
outcome-unknown settlement retain the same authority described above, and a
replacement worker recovers the same logical turn without replaying an
ambiguous provider operation. The emergency threshold is constrained above the
maximum admission target. Fixed-concurrency and control workers do not run the
guard.

**Ungraceful worker death is also survivable — bounded, never blind.** A hard
kill (SIGKILL, OOM, node loss, a rollout whose grace period expired) never
runs the graceful checkpoint; it surfaces to the session workflow as a
heartbeat-timeout `ActivityFailure` carrying the exact dead activity id. The
workflow does not fail the session independently for that shape: conversation
truth was still dual-written after every model response during the turn, so
the fenced `recoverTurnAfterWorkerDeath` activity atomically closes the lost
attempt, marks the same
logical turn `recovering` and the loop dispatches its next attempt. This is not
prompt-queue work and not an automatic Temporal retry of side-effectful work:
the resumed attempt sees everything durably checkpointed, including explicit
`interrupted / outcome unknown` tool results when an effect cannot be proven.
The dying activity never writes a competing cancellation or authoritative late
result.
A per-turn redispatch counter persisted on the turn row (ceiling 3) breaks
crash loops: the transaction that exceeds the ceiling appends the failure
events and fails the exact turn/session, and the workflow performs no second
split failure settlement.

**An attempt that returns without settling its turn is not a worker death.**
Losing a settlement race, or a wait that could not be armed, ends the activity
normally with status `cancelled` while its attempt row may still be open. The
result names the exit (`exitReason`) and the worker logs one line, "Turn
attempt ended without settling its turn". The workflow passes it on as
`returned` to `recoverDispatch`, which closes the exact attempt and requests
recovery with reason `attempt_returned`. The turn is tried again after one
second, doubling to a minute with every such end in a row
(`metadata.returnedAttempts`); the tenth in a row fails the turn with
`attempt_returned_exhausted` and the last exit. Any other end in between starts
that count again, and the worker-death ceiling is never touched. If the attempt
was settled meanwhile, the recovery is a stale no-op.

**Try again retains the failed logical turn.** `POST
/v1/workspaces/:workspaceId/sessions/:sessionId/retry` and SDK
`retrySession(workspaceId, sessionId, request)` require `sessions:control` and
the normal session-authorization seam. The request binds `clientEventId` to
`failureEventId`, with optional `model`, `reasoningEffort`, and `latencyMode`.
Clients retain that operation key and payload after a lost response. Success
returns `{ outcome: "accepted" | "replayed", turnId, failureEventId }`.

The activity-gated transaction checks the exact latest failure, active control,
and absence of live attempts, unresolved writers, pending tools, or retained
unknown tool outcomes. It reserves a durable receipt, updates only the failed
turn's execution selection/status, appends recovery audit events, and registers
a workflow wake atomically. It preserves the prompt, trigger, immutable authority,
goal snapshot, and canonical conversation/tool history. A never-claimed human
prompt becomes queued so ordinary first claim inserts its original history item
once; a started turn becomes recovering, and ordinary claim increments its
execution generation without inserting another user message. Completed tool
results are not replayed. Model selection remains subject to current model,
billing, provider-compaction, and retained execution-authority boundaries.

Stale failures, unresolved execution, and deliberate pauses return distinct 409
conflicts. Retry never resumes a paused workstream. Failures with no retained
logical turn and settled scheduled occurrences fail closed as unsupported;
idle credit exhaustion is not a failed-session retry boundary. A committed
operation replays before mutable model/billing checks, even after work advances.

The web failure banner is presentation over the stored event, which it never
rewrites. Uncoded provider failures and `provider_rate_limited` /
`provider_unavailable` / `provider_quota_exhausted` get short plain-language copy
(rejected credentials, provider billing or access, a used-up daily limit, quota,
rate limiting) with the exact recorded text behind a Details toggle. A closed
`provider_billing_error` instead uses neutral payment-detail copy: a general
billing refusal is not proof that credits are exhausted. Native Claude's
legacy authored credential rejection remains classified as rejected credentials.
A closed
`quotaScope` marker, on a quota turn failure or a quota-refused compaction, picks
the daily, monthly, credits or quota copy directly; the `failureDiagnostics`
projection carries it only as one of those four literals, and `providerCondition`
only as one of its five. Every
billing, access, limit and quota class points at the model picker ("Choose
another model below.") while the session still has the failed model selected. A bare leading HTTP status is
classified only for 401, 402, 403 and 429. Otherwise unknown uncoded or uncategorized preclaim failures
show a generic unexpected-error headline with complete recorded Details;
Modal task-router transport failures show an execution connection headline
without claiming command failure, provider loss or safe replay. A typed Codex
empty rejection gets a concise Codex headline; its account/plan diagnostic
remains in Details. Structural sandbox failures retain their existing copy
and recovery blockers. Retry stays hidden only for rejected credentials, and only while the
same model is selected: it stays hidden for that failure on that model even
after the key is fixed, when a new message re-runs the work. Billing, access,
daily-limit and quota failures keep Retry, because each condition can clear.
When the failed turn's model is the deployment's free model (catalog
`cost: "free"`), the daily-limit copy names the free model instead and lists
only the remedies the viewer can use: buying Opengeni credits, connecting a
model, or picking another model, with matching links. The connect remedy names
ChatGPT or SuperGrok only when the deployment enables that subscription, and
otherwise reads "connect a model provider". Every other model keeps the generic
daily-limit wording.
Failures with any other worker code keep their authored wording. This banner
projection does not change the shared React timeline's separate presentation.

A genuinely new `user.message` can still transition failed → queued and start a
new turn from stored history. This is a different intent from Try again, and
clients must not manufacture such a message for retry. Only `cancelled` — an
explicit terminal Cancel — is irreversible.

Every transaction that creates or re-enables workflow work also increments the
session's durable wake revision. An active goal has a second, goal-owned
monotonic wake/observed pair: terminal settlement advances it in the same
transaction as the workflow wake, and continuation materialization observes it
only alongside the typed update, event pair, usage fact, session transition,
and successor workflow wake. Single-target producers signal directly, including
an internal update that coalesces into a still-undelivered, often future-dated
revision such as a `wait_for_input` deadline, so it does not wait for the
10-second dispatcher tick; terminal background-command settlement returns its
committed wake and its caller signals it after commit;
recursive controls trigger the bounded dispatcher once without loading the
affected tree into API memory. Successful delivery acknowledges the exact
revision, and the dispatcher retries only due unacknowledged rows.
Temporal is therefore a nudge, never the work ledger, and a commit/signal crash
cannot strand the prompt. Repaired wakes inspect unsettled exact-attempt
interruptions so a live Pause/Steer still reaches settlement. The workflow
records a monotonic signal version before its final activity chain and refuses to
return when a signal arrived during that chain, closing the completion race.

Committed wake delivery is independent of recovery discovery, pause timers, and
automatic-title migration fanout. Discovery and ancillary producers have their
own maintenance cadence/execution; neither must finish before due user wakes
are signaled. Both cadences retain their ten-second period. The dispatcher
activity heartbeats actual progress (service resolution, claim, and completed
deliveries), not a liveness timer. Fifteen seconds without progress permits a
durable activity retry, with one-second initial and thirty-second maximum retry
backoff, rather than failing the singleton after its five-minute execution
ceiling. A cancelled attempt checks cancellation before doing further work;
duplicate signals remain safe because admission and acknowledgment are revision
fenced. Signals received during retry coalesce into another sweep, and an
outstanding signal at the history bound continues as a new execution instead of
waiting for a later maintenance tick. The `workflow-wake-dispatcher-retain-pending-v1`
patch preserves the old completion command when replaying pre-upgrade histories;
already scheduled activities keep their recorded timeout and retry options.
A provider or database outage can still
prevent delivery; this recovery contract does not claim to remove that outage.

### Repeated identical tool calls

A model can get stuck making one read with the same arguments over and over
while nothing changes. `installRepeatedToolCallGuard`
(`packages/runtime/src/repeated-tool-call-guard.ts`) wraps the function tools
of the turn's agent, its clones, and tools bound by name, and acts only on
tools declared read-only: `readOnlyHint: true` without `destructiveHint: true`
in the server's listing, or Opengeni's own `tool_list`, `tool_search`,
`skill_read` and `tool_result_read`. Once one exact call (same tool, same
arguments in any key order) has returned exactly the same result 8 times in a
row, an identical call started within 30 seconds of the last one that ran
returns a short notice as its result instead of running, and the run
continues. A changed result restarts the count, so reads whose results change
are never affected; polling slower than 30 seconds always runs. The notice is
the call's ordinary tool result, so it is recorded with the turn's other
results; there is no separate event.

An action always runs, however often it repeats with the same result: pressing
Tab again moves to the next field although each press returns the same text.
Shell commands declare nothing, so they count as actions. A model that repeats
one succeeding command is therefore not stopped by this guard.

### Failing tool-call loops

A model can also keep calling a tool that fails every time, for example when a
provider rewrites its tool calls into arguments written for another schema (one
production turn made 371 failing calls to one tool before ending). The model
does not recover on its own and every call resends the conversation.
`installToolFailureLoopGuard` (`packages/runtime/src/tool-failure-loop-guard.ts`)
wraps the same tools right outside the repeat guard and counts model responses
with failed calls since the last successful call. A count grows at most once
per model response (the SDK lists the agent's tools once per model step), so a
response of many parallel failing calls counts once and the model sees their
results. A failure is structural only: an error result (`isError`, an MCP error
result, the SDK's thrown-tool error, rejected arguments, including an input
guardrail's schema rejection such as `request_human_input`'s), the repeat guard's notice, a `tool_invoke` that ran nothing
(counted for the tool it named), or a call to a tool that does not exist. A
shell command that exits non-zero, a read of a failed command and an approval
refusal are results, not failures. A polling tool's failure (`command_read`,
`command_wait`, `session_wait`, `wait_for_input`, `write_stdin`: a timeout or
"still running") never counts. Any successful call resets every count, so
retries that succeed, polling and exploration never reach a limit. The counts
belong to the turn, not the attempt: before its first model request an attempt
replays the turn's newest durable tool calls and results
(`seedToolFailureLoopGuard`, read with `getSessionTurnHistoryTail`; a call after
a result starts a new response), so a
retried or resumed attempt keeps them. A failed read of that history only
loses the earlier counts; it never fails the turn.

A response is counted once all its calls settled (when the gate finishes
the response's tools, or at the latest when the next model step lists its
tools): any successful call in it resets every count, whichever call finished
first. At 10 responses in a row with a failed call of one tool, or 20 responses in a
row with only failed calls across tools, the
guard ends the turn through the attempt's input-wait gate
(`InputWaitYield.stopTurn`): the turn ends at that tool boundary and the model
gets no further request, so it cannot answer over the notice. The limits sit
above the repeat guard's 8, so an identical call gets that notice first. The
worker settles the turn as completed with the harness's notice as its final
answer (`agent.message.completed` with message id `tool_failure_stop:<attemptId>`,
phase `final_answer`, and the same `turn.completed` output), for example "Opengeni
stopped this turn because the model kept calling the sandbox file publish tool
and it failed 10 times in a row.". On a model the workspace brings itself (its own key
or provider) the notice adds "Try another model for this chat.". An active goal
keeps running: its next continuation is paced like any no-input continuation
(`OPENGENI_GOAL_IDLE_BACKOFF_MS`), so a short outage of one tool does not stop
a long-running goal. Only the third stopped turn in a row
(`TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS`, counted from the newest finished turns'
`tool_failure_stop:` messages) pauses it in the same commit, with reason
`continuation_failed` and the notice as rationale; directed input resumes it as
for a failed continuation, and a prompt already waiting skips the pause. Before settling, the worker appends the notice to the turn's history as
an assistant message, once, so the next turn's model sees how this one ended.
Tools, `tool_choice`, the system prompt and every earlier request byte stay
unchanged. No event type, field or migration is added.

### Cut-off tool calls

A Claude response can reach `message_stop` with a tool call still open, or stop at
its output limit after it began one. Such a response is not charged, so none of its
calls run, finished ones included. In a turn it still ends normally
(`packages/runtime/src/cut-off-tool-call.ts`): its text and signed thinking are
kept, and every call keeps its id and name with `{"_cut_off":true}` as its
arguments. The failure guard answers each call instead of the tool, without asking
for approval: "Not run: your reply was cut off, so none of its calls ran. Make them
again, with less in each reply." No call starts before the response has ended, so
none has run by then. This also holds when the output limit came in text after
finished calls.

Each such response counts once as a failure, and three among the last ten responses
with tool calls end the turn with a notice that asks for the work in smaller parts.
Successful calls in between do not reset that count, so at most two of any ten such
responses continue uncharged; it is not a cap on the turn's total. It is read back
from the calls' arguments in history on a retried or resumed attempt, up to 1,000
rows, so an old cut-off can be missed there, never added.

A response that ends unfinished without an open call, or without its final
`message_delta`, is an interrupted stream and recovers the turn like one. A title,
a compaction and a public model call have no tool step to answer a call, so for
them a cut-off call still fails the request.

## Goals — what makes long runs continue

Agents stop prematurely. A **goal** flips the default so terminal settlement of
the last turn arms one durable Postgres continuation obligation and the agent
must explicitly `goal_complete` or `goal_pause` to stop. A locked transaction
materializes one revision as one typed goal-continuation update, its audit
events and usage fact, the exact latest finished causal turn plus its personal
delegation snapshot, and the next workflow wake. The stable
`goal-continuation:<goalId>:wake:<revision>` identity makes a lost commit
response/retry a no-op rather than another logical continuation. The update
joins the next bounded internal batch and never appears as a human queue row.

Queued human input and Steer always win; approval, same-turn recovery,
provider-capacity wait, recursive Pause, and cancellation block synthesis.
Temporal activity failure records a delayed outbox wake and may close the
workflow; `signalWithStart` later reconstructs delivery from Postgres without a
human message or model polling. A dead worker may re-dispatch the same logical
goal turn under a new fenced attempt, but cannot materialize or bill another
continuation. The goal API projects scheduled/running/blocked/invariant-broken
from one repeatable snapshot so UI state never guesses from `active` or `idle`.
Agent `goal_update` is itself a revisioned command: its stable operation key is
target-scoped across replacement attempts, while the receipt retains the
original attempt for audit. Receipt/result, goal version, session-sequenced
event, and mutation commit atomically. A lost response can therefore be
reconciled from a recovered attempt without double-applying the update, and an
old replay returns its stored result rather than overwriting newer goal truth.
Consecutive continuations that consumed no external input are paced by a
delayed workflow-wake row (`goal_idle_backoff`), never by a Temporal timer or a
cap; any new input pulls that wake to now, and the claim that binds a goal turn
to a batch carrying other machine input restarts the no-input streak.
Full detail in `docs/goals.md`; goals are bounded by budget/admission policy and
explicit lifecycle control, not an inferred progress score.

## Conversation, audit history and retained Knowledge

A session's content lives in three places. Keep them straight; reaching for the
wrong one is the classic mistake.

Application-provided `modelContext` follows the same rule: it is ordinary
model-visible user-role content attached to one accepted message, not a system
or developer instruction. Initial, queued Send/Steer, realtime delegation, and
finalized transcript handoff all converge on the same canonical history shape.
Because the newest message carries the changing bytes, persistent
`Agent.instructions` and earlier history remain prompt-cache stable. Public
turn/queue projections and the standard timeline omit the field; full event and
audit reads may return it, so it is never a secret boundary.

The current time follows the same rule. Claim renders every accepted user-role
message (human/API Send, Steer, realtime entries, goal continuations) with a
separate `[Message sent Saturday 2026-09-26 07:51 UTC]` part taken from the
turn's durable `created_at`, the acceptance time rather than the claim time, and
persists it with the message. Delivered machine-input batches state their
`deliveredAt` and each member's `createdAt` the same way. The model therefore
knows the date without a tool call, nothing is computed at inference time, and
recovery replays the stored bytes. The instructions never contain a clock.

1. **`session_history_items` — conversation truth (the model-facing store).**
   Ordered, protocol-preserving SDK `AgentInputItem` JSON, exact for accepted
   content and RLS-scoped. Token-shaped strings, headers, assignments, URLs,
   PEM-looking text, and configured-secret-shaped strings are never classified
   or rewritten. A new turn's
   input is built from this store. Ordered PostgreSQL `json` columns preserve
   object-key order, with trigger-synchronized `jsonb` projections for existing
   SQL queries. The pending-call ledger uses the same representation. Reads use
   normal JSON decoding without sorting or another database round trip. Legacy
   rows retain their already-normalized order. It is dual-written as the agent streams
   (reconciled after every model response and at every turn-end path) so a crash
   loses at most the single in-flight model call. Ordinary inference has no
   second conversation-memory read path. At this persistence boundary only,
   JavaScript SDK object properties whose value is `undefined` are treated as
   absent, matching their JSON wire meaning; arrays and every other non-JSON
   graph fail closed with the exact offending path. Historical inline image and
   screenshot items remain backward-compatible model history. New
   `computer_screenshot` and `view_image` typed PNG/JPEG/WebP bytes are validated
   and retained inside the tool invocation, before its result can enter live SDK
   history. The later SDK event only projects the established receipt, so
   event/state ordering cannot expose inline bytes to reconciliation. Every new
   history copy receives the deterministic bounded artifact receipt (or an
   explicit unavailable fact), never the provider object key or re-encoded
   base64 source.
   Function-transport `view_image` also validates the declared data-URL type
   against those supported magic bytes before constructing structured model
   image content. Unsupported or mismatched bytes return a concise conversion
   instruction as the tool result, so they cannot become a provider-level
   invalid-image request.
   New generated images follow the same no-inline-byte rule but are permanent
   workspace files: native hosted base64 is retained before serialization and
   adapter tools return the same compact `generated_image` receipt. A later
   model request projects that receipt to a deterministic artifact fact without
   provider identity, signed URLs, object keys, or base64. See
   [`image-generation.md`](image-generation.md).
   Tool results are lossless. One result shows the model at most its inline
   tool-output policy as text: 25,000 approximate tokens, 100,000 UTF-8 bytes,
   by default (`OPENGENI_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS`, the same as
   Claude Code's default MCP output limit). A larger result is a successful
   tool: its full model-visible text (text blocks and the
   `Structured result: …` line, exactly what the model would have seen) is
   stored whole as a workspace File (`text/plain`, object key
   `…/tool-results/<resultId>.txt`), and the model receives a view that fits:
   a first line marking the result partial (its total size, the bytes shown
   and the exact call that reads on, such as
   `tool_result_read {"resultId":"…","offset":99012}`), the start of the
   text, then a bracketed Opengeni note after the part shown with the same
   call. The first line is there because a model reading a long result
   otherwise meets the only sign that it is partial after the content it has
   already acted on. Shell output (`exec_command`, `write_stdin`) keeps its
   head and tail in the view, with the first line naming the bytes left out
   and the note in the middle where they are, since the end of a command's
   output usually matters most. Cuts fall on UTF-8 characters and, when one is
   near, on line ends. The receipt (`tool_result_stored`: `resultId`,
   `byteSize`, `notShownFrom`, `notShownTo`, `sandboxPath`) rides in `_meta`
   under `opengeni/toolResultStored`, which the model never sees. Any other
   `_meta` of the result is kept beside it. Images are not text: they count
   only toward the 1 MiB transport bound on the whole result, and an image
   past it is withheld with a note naming its type and size.
   The one seam is the per-caller projection for attempt tools (MCP gateway
   and connector tools, in-process definitions) and a wrapper on every
   function tool the Agents SDK invokes (shell, web fetch and the rest), so
   no tool implements paging itself. `tool_result_read` reads any stored
   result of the workspace by `resultId`, byte `offset` and optional
   `maxBytes` (at most the inline size, less 1 KiB) from durable storage, so it
   works with or without a sandbox; each read names the offset to continue
   from. Results stored by the earlier 1 MiB spill (exact JSON under the same
   `tool-results/` prefix) read the same way. When a sandbox is already
   running, the store also writes a copy at `tool-results/<resultId>.txt`
   under the placement's root and the note names its absolute path, so the
   shell can search it; the store never starts a sandbox for that. The ids are
   derived from the attempt and the operation or call id, so a retried store
   reuses its File. One cut stays the model's own choice: when a shell call
   passes `max_output_tokens`, the sandbox provider shortens that output to
   the requested size before the seam (the Agents SDK `truncateOutput`
   head-and-tail view with its `Original token count` line), and that middle is
   not stored; the model asked for the smaller view and can rerun the command
   without the bound, which sends the whole output through the store. Without
   `max_output_tokens` the provider returns the output whole. A store failure
   shows the start with a note that the rest
   could not be kept. Codemode callers receive exact results (the 16 MiB
   Codemode journal cap is unchanged). An attempt-gateway MCP result is
   bounded only by the 8 MiB MCP transport cap before this seam.
   `tool_result_read` follows the session's frozen first-request tools
   revision. From revision 2 it is in every request (when the agent allows
   it), with or without a router, so the note names a call the model can make
   at once: when the reader had to be found through tool search first, models
   read on after only a small share of cut results and answered from the part
   shown. Sessions of revision 0 and 1 never carried it, so for them it stays
   a deferred tool behind the turn's search router, loaded by exact name,
   which changes no prompt prefix; it is offered only on turns that expect
   the router for other deferred tools, and a turn of theirs without a router
   has the shell copy when a sandbox runs and is otherwise told to narrow the
   call. A model `skill_read` of several paths returns each file whole or not
   at all: when they do not all fit one result, it returns the first files in
   request order that fit and, before them, names the rest with their sizes
   and the exact `skill_read` that returns them, since a Skill file cut in the
   middle reads as complete instructions. One file larger than a result is
   still stored and shown as a view (Skill files may be up to 2 MiB). Only
   results produced from now on pass through the store; history already sent
   is never re-rendered, so views in the earlier format replay unchanged.
   The request-time truncation behind the store applies 1.2x the
   policy (120,000 bytes by default), so it never cuts a view or an inline
   result, and since it only grew (Codex models never drop below their former
   10,000-token policy), every item bounded under the earlier policy replays
   byte for byte. See `packages/runtime/src/model-tool-result-store.ts`,
   `apps/worker/src/activities/agent-turn/tool-result-store.ts` and
   `apps/worker/src/activities/agent-turn/tool-result-read-tool.ts`.
   The same per-caller seam applies model-only projections:
   a model call to `knowledge_search` or `knowledge_prepare_save` receives a
   compact copy without bookkeeping or repeated preview text (search cards show
   the first results' best passages whole within a bounded response budget and
   mark a shortened snippet `truncated`), and its history
   item and event record that copy, while Codemode receives the exact executor
   result. See
   [model-visible discovery results](knowledge.md#model-visible-discovery-results).
   A local MCP bridge may also supply its own model-visible copy through
   `LocalMcpBridgeServer.projectModelToolResult` (the Gmail bridge's compact
   mail cards, see [Gmail](gmail.md#model-visible-results)); it runs before
   the inline-size check, Codemode keeps the exact result, and a
   projection that throws leaves the exact result in place.
   User attachment rows store stable file references, not inline bytes. Active
   messages reconstruct the same authorized receipt and supported image content
   across turns and before compaction. File metadata is batch-authorized once
   per turn and bytes are memoized; object reads have bounded concurrency.
   Historical images do not cause sandbox remounts. Each image retains the
   existing inline admission limit; adding an image does not evict older images.
   Inline delivery needs the file's sha256: upload completion computes it from
   the stored bytes when the client sent none (files up to
   `MAX_INLINE_MODEL_ATTACHMENT_BYTES`), so a plain REST upload is inlined like
   an SDK upload; a client digest is never replaced.
   Before blob reads, a 64 MiB raw-image transport limit bounds both accumulated
   per-turn bytes and repeated images in each request. Exceeding it fails the
   turn explicitly without altering history; compaction cannot bypass it.
   Such histories require a smaller conversation or a fork before the heavy
   messages until a streaming image transport exists.
   Missing/corrupt eligible bytes fail preparation rather than silently changing
   context. Compaction preserves images in retained messages and charges their
   projected token cost. Its omitted-file catalog is reference-only, so it does
   not rehydrate images from messages deliberately replaced by compaction.
2. **`agent_run_states` — requires-action sentinel plus control snapshots.**
   Pauses flush completed-pair history, then persist the bounded open suffix
   on `session_pending_tool_calls` (the pending call item, tied reasoning the
   sanitizer would drop, and interruption kind). Unpaired calls never enter
   model-facing `session_history_items`. The same settlement writes the
   open-suffix sentinel into `agent_run_states` with pending-approval /
   human-input snapshots. Resume settles one suffix member
   (human-input response, approval invoke through the existing MCP execute-once
   fence, or rejection), promotes reasoning + call + bounded result as one pair,
   and either stays `requires_action` without a model call or continues from
   history. Before that continued model call, the exact resumed attempt
   idempotently attaches machine input inside its frozen pending-event sequence
   boundary, after the paired result in canonical history; input accepted later
   remains pending for the next turn. Missing suffix rows fail closed. It does
   not reconstruct SDK `RunState`.
   Historical sandbox envelopes receive one exact-path compatibility repair before
   SDK validation: invalid non-record `exposedPorts` values are removed only from
   the root and `sessionsByAgent[*]` session envelopes, while provider state and
   every unrelated envelope field remain intact. Provider predeclared-port arrays
   stay in provider state and are never emitted as SDK endpoint records.
   Do not use it as conversation memory.
3. **`session_events` — the exact human/audit timeline for accepted payloads.**
   Append-only, per-session sequence numbers, drives replay/SSE/UI. Event content
   is never secret-scanned or rewritten. Full REST reads, compact text-delta
   batches, SSE, and browser chat preserve that content, including long messages
   and tool outputs. Pagination and loaded-history windows select whole events;
   they never replace content with omission markers. Explicit monitoring
   previews remain separately bounded and must not be reused as full messages.
   A newly retained `computer_screenshot` event instead carries only its closed
   session artifact receipt after settlement succeeds, or a typed unavailable
   reason if validation, quota, or storage could not establish that receipt.
   Events remain a separate timeline and must never be used to
   reconstruct the target session's model conversation. A manager can inspect an
   independently bounded cross-session monitoring projection as ordinary tool
   output; that does not turn audit events into conversation truth.
   `packages/runtime/src/run-events.ts` emits one `agent.message.completed` per
   provider message, with its `messageId` (when the provider sent one) and
   `phase`: `commentary` or `final_answer` as a Responses provider declares it
   (deltas carry the phase declared in `response.output_item.added`), or else
   the SDK's own rule: `commentary` when the same response asks for client tool
   work or ends with a later message, since the SDK never returns such a message
   as the final output, and `final_answer` for the message it returns. A
   Responses message completes at its own `response.output_item.done`, before
   the next message streams, rather than with the SDK's run items after the
   whole response; an undeclared one waits only until its phase is known. The
   worker publishes the phase-less settlement copy with `turn.completed` only
   when the stream did not already complete the final text. Commentary is activity, not an answer: it creates no unread
   attention, never wakes `session_wait` change mode or becomes a Slack post, and
   stays out of the SDK chat reply. The exception is the reply a human's message
   received before its turn waited for input, which settlement records on
   `turn.completed` (see the `wait_for_input` boundary above).
   `assistantMessagePhase`, `isStreamedAssistantMessageCompletion` and
   `turnCompletedReply` in `@opengeni/contracts` are the shared classifiers;
   `phase` stays optional for older events.

Retained screenshots have a separate database/object lifecycle, not a fourth
conversation store. Preparation creates a deterministic pending file/artifact
pair and reserves exact workspace bytes. Verified provider settlement moves
`quota_state` from `reserved` to `ready` once; duplicate settlement replays the
same ready row. Session, turn, and attempt deletion use nullable `SET NULL`
references plus `cleanup_queued`, preserving the object, file row, and charged
quota until maintenance owns cleanup. Generic file deletion is restricted while
the lifecycle row exists.

The global bounded reaper claims stale pending, expired ready, and queued
cleanup rows with an exact UUID. A reconcile observation that is missing or
mismatched must first atomically promote that exact claim to `cleanup_pending`;
only then may it issue the idempotent provider delete. If a concurrent writer
settles the artifact ready, settlement clears the claim, promotion fails, and
the reaper cannot delete the live key. Terminal completion releases the
artifact's explicit reserved/ready quota bucket idempotently. Detached-session
cleanup removes the lifecycle and file rows only after provider deletion; a
late PUT racing parent deletion is compensated by deleting the now-unowned key.
Authenticated session artifact routes expose sanitized metadata and one bounded
range at a time, and the SDK verifies assembled length and SHA before React
renders an object URL.

Model-history materialization reads a retained screenshot under the current
turn's file authority. In a shared session, a screenshot another participant
retained privately keeps its workspace-visible lifecycle row, but its file is
hidden from this requester. Because generic file deletion is restricted while
that row exists, such an image is withheld, not deleted. It is replaced in the
model view with the same neutral "not available to the current requester"
receipt as history attachments: no bytes, no fetch instruction. The turn
proceeds, the authority boundary is unchanged, and canonical history keeps the
marker, so a requester with access still receives the pixels. Lifecycle failures
are unchanged for every requester: a missing row is still `deleted`, a
non-ready or expired row still fails as before, and bytes that do not match the
recorded size, SHA-256 or dimensions still fail closed as `invalid_content`.

Only the newest tool-result images reach the model with their pixels. When a
turn attempt prepares its history from stored history, images older than the
newest three are replaced, in batches of five, by a short text note (one per
tool result): for `view_image` it names the path to view again (showing the
file as it is now); for any other tool it asks the model to take a fresh
screenshot or observation instead of repeating an action, because tools such as
`interaction__browser_act` act as well as capture. When an attempt starts, the
history therefore carries three to seven images; images added during the
attempt all stay until the next one. The note is computed once per attempt, so
every model call of a turn sees the same prefix, and the omitted set only grows,
so the provider's prompt cache stays valid between batches. Each new batch
makes the provider re-read the history after the first newly omitted image
once; the batch size spreads that over five images, and the saving grows with
every later call that no longer resends them. Context compaction's summarizer
sees the same notes. A request too large in bytes applies the same rule in the
middle of a turn and stores its choice in `session_history_items.image_note`;
see [Claude request bytes](context-compaction.md#claude-request-bytes-and-image-heavy-recovery).
Omitted images are not read from storage, canonical
history keeps their markers, and user attachments and native
`computer_call_result` screenshots are not affected; Opengeni's own
`interaction__browser_*` and `interaction__computer_*` screenshots are function
results and are omitted like any other
(`omitOlderHistoryImages` in `apps/worker/src/activities/retained-screenshots/history-omission.ts`).

Recording excerpts (`recording_audio` and `recording_frames`, see
[recordings](recordings.md#recordings-for-the-chats-agent)) use the same
lifecycle with their own kinds: `recording_audio` (MP3) and
`recording_frame` (JPEG; one tool result may hold up to eight). Their rows
have no expiry: they stay until their chat is deleted, which queues them for
the same reaper (screenshots keep their 30 days). They never appear in the
person's files. Canonical history stores only the receipts; each request
inlines the same stored bytes, so the projection is byte-identical on every
request, after compaction, and after the full call recording has expired.
Older frames are omitted like other tool-result images, with a note that
gives the exact `recording_frames` arguments to fetch them again. Audio is
never omitted, and it is inlined (as `input_audio`) only on a request whose
model and route take audio input; elsewhere it projects as a short note
saying this model cannot take audio input, so switching a chat's model
never sends audio a route would reject.

A message that has a recording behind it (a voice call's hand-off, or a
dictated message) gets one reference line naming the recording and, the
first time in the chat, a one-line notice naming the recording tools the
turn offers. Both join the turn's operational notice, a new item after
history; whether the notice is needed is decided from history items before
the turn, so a retried attempt adds the same text, and earlier items never
change. A hand-off steered into a turn that is already running carries
neither.

Generated images have a separate permanent workspace-file lifecycle. Adapter
provider calls first cross a durable prepared/provider-started fence; after the
provider may have run, recovery may finish an existing deterministic upload but
must not repeat generation. Native hosted generation stays inside the ordinary
model-call crash boundary. Successful bytes are validated and retained once,
then materialized into the active sandbox for that turn. Historical receipts do
not trigger later eager copies; an agent retrieves the workspace file explicitly
when needed. A sandbox-copy failure never invalidates the permanent artifact or
replays paid work. Canonical:
[`image-generation.md`](image-generation.md).

Structured human input adds a durable control checkpoint, not a fourth memory
store. When the built-in `request_human_input` tool interrupts a run, the same
transaction stores its request rows, the open-suffix pending-tool receipts,
the `agent_run_states` sentinel, the `requires_action` projection, and
requested events. The request row is
owned by the exact turn execution generation; its creation attempt is only
provenance. Answer, allowed skip, expiry, or cancellation is first-writer-wins
and becomes structured output for that same SDK tool call. It never becomes a
synthetic queue row or `user.message`. A replay-safe workflow timer settles
expiry, Pause preserves the pending interruption, and permanent replacement
settles it as cancelled. Canonical: [`human-input.md`](human-input.md).

Cross-session monitoring is tail-first and selected in PostgreSQL. With no
cursor, REST/SDK/MCP monitoring omits raw message, reasoning, command-output,
and PTY deltas, uses `summary` payloads, and returns exact covered-sequence and
continuation facts. Type filters and the `control`, `terminal`, `failure`,
`checkpoint`, `tool_receipt`, and `provider_account` semantic classes share one
union-then-subtract algebra; explicit exclusions win, while an explicit include
can opt a type back in from the monitoring defaults. `latest` is instead an
exclusive typed newest lookup: it cannot be combined with include/exclude type
or class filters, so its requested class cannot be unioned away or subtracted.
Explicit forensic REST/SDK
pages can return the exact retained audit projection, but remain count/byte
bounded and cannot recover source bytes that the audit boundary omitted. The
MCP result is separately capped to 64 KiB of exact pretty-printed JSON and never
advances a cursor over an event it did not return.

Session discovery is a separate compact monitoring projection, not a list of
full session rows. `sessions_list` defaults to deterministic descending
`(created_at, id)` order and can instead use the durable descending
`(activity_xid, updated_at, id)` activity order. `updated_at` is the
display/keyset suffix, not the monitoring clock. Xid zero is the untouched
pre-expansion bucket and traverses by exact PostgreSQL timestamp/UUID suffix.
Updated ordering uses a live keyset, not a retained row snapshot; relevance
alone freezes a numeric snapshot-xmax ceiling. Writers stamp the top-level
transaction ID in a BEFORE trigger, in the original row write. Scoped writer
handles retain tenant/actor proofs and domain fences but never advance a shared
workspace counter or perform a second activity-finalization write.

An incremental page captures snapshot xmin in the same statement as its rows
and returns its tagged decimal token as `updatedThrough`. The next scan passes
that value as `updatedAfter` and includes visible xids at or above it, with no
upper bound. Continuation pages retain the first page's watermark. Lower xids
that commit late remain eligible on the next scan: delivery is gap-free and
at least once, not exact once or an event log. Finish every continuation before
advancing the token. Legacy revision tokens restart conservatively on new
readers; old readers and new tokens have an explicitly limited mixed-rollout
compatibility window. See [session activity transaction IDs](session-activity-xid.md)
for token encoding, cache invalidation, rolling safety and the subsequent
contract cleanup. Known targets should be read with exact-ID `session_get`, whose model-facing
projection independently bounds every aggregate and the complete pretty-printed
response to 64 KiB; the REST session detail contract remains unchanged.

`sessions.updated_at` records semantic monitoring activity time, while
`sessions.activity_xid` records the writing transaction's allocation order; raw
stream volume advances neither. A batch containing only raw message, reasoning,
sandbox-command-output, or PTY
deltas advances `last_sequence` but does not advance `updated_at` or
`activity_xid`. The same holds for infrastructure diagnostics
(the list in the trigger function
`advance_session_event_cursors_for_inserted_events`, last changed in migration 1878): sandbox box
created/terminated/snapshot, env drift, route reconciliation, workspace
capture announcements, and machine recovery/restore/restart notices. The idle
reaper's `sandbox.box.terminated` fan-out therefore no longer makes every chat
sharing a drained box look recently active. Attention events such as
`sandbox.box.lost` remain activity. A semantic event or explicit session mutation advances
the timestamp and stamps the same top-level xid on every session changed by
that transaction. This keeps
updated-order discovery useful even while a productive session emits a large
raw token or terminal stream; `session_events` remains the exact sequenced
audit path for those retained previews.

Provider bookkeeping is not an explicit session mutation for this purpose:
workspace Codex source changes, automatic policy pins, and recording the last
used Codex credential preserve both activity fields. A human's explicit
in-session account switch still counts, as do the ordinary turn/message events.
Migration 0426 corrects the workspace affinity-reset trigger without rewriting
historical activity. Retained events cannot reconstruct every legitimate
non-event session edit, so historical recency repair requires explicit reviewed
candidates rather than an automatic global backfill.

Operation-keyed session commands retry only their rolled-back database
transaction on PostgreSQL deadlock or serialization SQLSTATEs, with a bounded
attempt count. Durable operation receipts make those retries idempotent;
publication and workflow wake delivery remain strictly after commit and are
never replayed by the database retry loop. Terminal persistence errors expose a
fixed safe message plus structured diagnostics while retaining the exact driver
failure only as the internal cause.

Those durable stores are still not the realtime or browser representation.
NATS chunks bounded notifications; session SSE always re-reads canonical events
from Postgres rather than rendering those notification previews. Each SSE body
queues at most one complete frame, retains one latest-wins
live notification, and uses bounded-page Postgres replay/gap fill. If a second
write sees non-positive `desiredSize` for 30 seconds, the API errors only that
connection, releases its upstream subscription, and records a fixed-label bound
metric; reconnect resumes from the client's last observed durable sequence.
REST uses byte-targeted forward prefixes/backward suffixes; an oversized event
travels intact and alone in a page or frame, so it cannot strand its cursor. And
React retains one direction-aware count+byte window. Live/default accumulation
keeps the newest suffix. If backward paging retains an older prefix and evicts
the live tail, the hook aborts that iterator and reconnects from the retained
high-water mark, replaying the evicted tail before appending newer live rows.
Its highest-ever-observed sequence and latest status are stored separately from
that rewindable resume cursor. A single event exceeding the browser byte target
is retained alone rather than shortened or dropped. Model tool-output budgets
and explicit diagnostic summaries are independent of this full-content contract.
Previously lost source bytes cannot be reconstructed from omission markers.

Workspace-control events follow a smaller independent contract because they are
cursor invalidations, not evidence or conversation history. Human reason input
is limited to 8 KiB UTF-8 (and cannot contain NUL), authenticated actor ids are
limited to 1 KiB, and the durable event is at most 16 KiB with explicit original /
delivered / omitted byte facts for guarded historical or direct-writer values.
The generic full value was not retained. NATS asserts a 32-KiB message, SSE uses
the same one-frame connection queue, and REST pages use a separate 1-MiB
byte envelope plus the last delivered sequence as the resume cursor. Replaying
one guarded poison row must still advance to every later durable revision.

Sandbox recovery state is persisted separately again. The group lease owns the
authoritative provider/archive/restore/workspace projection and epoch;
`sandbox_session_envelopes` stores the small per-session provider/manifest
descriptor used to reattach and can supply a legacy archive only through the
lease's atomic revision-selection step. Both are decoupled from the RunState
blob. The current artifact's `archive_generation` remains the immutable capture
boundary while later tool admissions advance `workspace_generation`. Global
holder reconciliation claims a bounded lease-first `SKIP LOCKED` batch before
it deletes stale holders or recomputes counts, so an in-flight acquire is
deferred to the next sweep rather than overwritten from a pre-wait snapshot.

See issue #35 for the rationale and the dual-write → flagged-read → default-flip
migration history.

One consequence of client-side conversation truth: model calls must not depend
on the provider's server-side response store. Provider-assigned item ids
(`rs_`/`msg_`/`fc_`…) are resolved against that store, and a response that
streamed successfully can be missing from it on the very next call, failing a
long run mid-turn with 400 "Item with id … not found". The runtime therefore
strips provider item ids from every model-call input by default
(`OPENGENI_OPENAI_PROVIDER_ITEM_IDS=strip`) and round-trips
`reasoning.encrypted_content` instead
(`OPENGENI_OPENAI_REASONING_ENCRYPTED_CONTENT=true`), so requests are
self-contained for reasoning continuity rather than depending on provider storage.
Hosted web search needs a separate include-backed projection: Azure otherwise
hides its search evidence behind the stored `ws_` ID even when results are inline.
When native search is attached, the Azure request policy requests sources and,
with enabled reasoning, result snippets. `hosted-search-evidence.ts` exposes only
actually returned URLs/titles/snippets as one bounded, explicitly untrusted
search record before model and portable-compaction accounting: a user-role
runtime record for sessions in the `runtime` form, the original assistant-role
message for older sessions until that changes no sent text (see
[search record forms](web-search.md#hosted-evidence-across-tool-calls)).
Canonical hosted records remain unchanged. Missing legacy includes cannot be
reconstructed; sources alone cannot supply page facts, and native citations are
not guaranteed. See [hosted evidence across tool calls](web-search.md#hosted-evidence-across-tool-calls).
New history rows omit Responses output-only item `status` at persist
(`canonicalizePersistedHistoryItem`); pairing is `call_id`. The Codex
subscription fetch still strips leftover item `status` on the wire for
already-stored SuperGrok rows and mid-turn SDK items because the
ChatGPT/Codex input schema 400s `Unknown parameter: 'input[N].status'`. That
strip is request-local and does not rewrite stored history. Hosted tool calls
(web/file search, code interpreter and image generation) retain their actual
`status` at persistence and native replay because it is required replay data, not an
output-only annotation. Projected search evidence carries the known status as a
historical fact instead. Missing historical evidence is not invented or
backfilled by normalization.
If Codex nevertheless rejects that exact opaque artifact with its recognized
HTTP-400 encrypted-content family, the current attempt atomically marks only
the exact active reasoning/compaction row IDs whose opaque artifacts
participated in the rejected request as provider-invalid.
Their durable rows, readable content, provenance, and timeline truth remain
intact. Recovery then reclaims the same logical turn with a new attempt and
builds one temporary input view that omits or neutralizes only that rejected
identity; an unusable remote-compaction blob is omitted because no portable
plaintext exists. Credential identity is irrelevant. A generic 400, a different
provider error, or a rejection that invalidates none of that exact candidate set is terminal
rather than an equivalent retry loop.

The family is recognized either by the exact provider code
`invalid_encrypted_content` or by the decrypt/parse sentence family, and the
remote-compaction request is in scope: `shouldRecoverCompactionProviderFailure`
lets a `CompactionProviderResponseError` carrying that rejection reach the same
invalidation settlement instead of settling `context_compaction_failed`, because
the compaction request sends the same opaque artifacts as the ordinary request
that preceded it.

Every other definitive provider rejection of the compaction request (HTTP 400,
413, or 422) remains terminal, but it is no longer opaque. The worker persists a
closed `providerRejection` record on both the `turn.failed` payload and the
`session.context.compaction.skipped` landmark: `httpStatus`, the provider
`type` and `code`, the rejected `param` path (for example
`input[12].encrypted_content`), and the provider request id. The provider
message is never persisted because it can quote conversation input. The failure
text names those identifiers and states that repeating the request fails the
same way until the conversation changes; the timeline's compaction pill shows
the same identifiers instead of the generic "request it again to retry" copy,
which only applies to a transient failure.

Subscription, model, and provider-route changes never alter canonical history
or a call waiting for approval. Responses consumes canonical protocol history with
narrow request-local compatibility projections. Included hosted-search evidence
is projected into bounded untrusted historical facts on every API; Chat Completions
also receives a request-local transcript view for item types its wire protocol
cannot represent. Historical `tool_search` and other
tool call/output pairs are completed facts, not authorization to execute again.
The projection is discarded after the request. Portable sessions may switch
between supported providers; `remote_v2` sessions remain Codex-only.

## Agent-loop request lifecycle observability

The user-visible startup critical path is also durable and phase-specific. The
existing `turn.queued`/`turn.started`, `sandbox.operation.*`, `rig.setup.*`, and
`agent.model.request` events reconstruct queueing, box establishment, sandbox environment,
repository/file work, and provider first byte. Compact
`turn.startup.phase.started|completed|failed` checkpoints cover
tool connection, model-request preparation, and post-provision preparation; terminal payloads contain only a
closed phase name and non-negative `durationMs`. In particular, lazy
`sandbox.provision` completes as soon as the box is established, before owned
sandbox environment/repository/file setup, so “Starting sandbox” never absorbs unrelated work.
Model-request preparation is an enclosing span: it begins when control enters
the runtime and ends at the provider transport boundary, so it may include the
sandbox, sandbox environment, repository, and other setup rows whose starts appear below it.
The timeline labels that overlap explicitly instead of presenting the parent as
an additional sequential wait.

Managed eager and lazy setup also records completion-only startup receipts and
the existing startup histogram/spans for `credential_resolution` (host material),
`credential_mint` (Git/Codemode credentials, including a prefetched mint's remaining
wait), `credential_materialization` (renewal handoff and the fenced initial write
or clear), `client_publication` (release asset load, storage publication and fresh
download URL), and `client_readiness` (in-box verification/install, including the
editor fallback). `credential_seed`, `credential_hooks`, and `artifact_runtime`
cover the other turn-private hooks. Resolver binding has its own
`run_credential_binding` metric/span. Inapplicable hooks emit nothing; no-op
prerequisite branches can record near-zero time. Publication can complete without
a URL when storage is unavailable: readiness then includes staging the same
release bytes through the provider editor. No credential, URL, hook output, or
error text enters these receipts. Completion timestamps are captured before
event delivery. Receipts are batched once per preparation boundary rather than
adding a database round trip per hook; observation failures preserve the
operation's result. `startup_phase_delivery` measures that batch delivery, and
`sandbox_provision_receipt` measures the existing provisioning-completion write.
`run_git_credential_mint` measures the full prefetched mint, distinct from the
remaining wait in the visible `credential_mint` row. Shared rig claim/join time
remains covered by the existing shared-preparation metric.

These startup checkpoints and receipts are progress only: nothing reads them
back before the first model request, so startup does not wait for their
delivery. Each attempt writes its events through one ordered lane. A checkpoint
or receipt starts its append at once, after every append the attempt already
issued, and the preparation continues; every awaited append (the
`agent.model.request` started audit among them) and the turn settlement start
only after the checkpoints issued before them. The event log therefore keeps
the order the work produced, and the audit still commits before the request
leaves the worker. A checkpoint that cannot be delivered does not fail the
turn; a fenced attempt is still refused by its next awaited append. Activity
finalization waits for any checkpoint still in flight. `startup_phase_delivery`
measures only the append itself, not time spent queued behind earlier appends.

The managed client download is gzip-compressed under a `.json.gz` object key.
Its identity remains the digest of the original release JSON, not the compressed
representation. Installation accepts compressed or legacy plain transfers,
limits decompression to the expected release size, verifies the original digest,
and installs the same files into the same digest-addressed directory. Warm reuse
still verifies installed files without downloading. A failed transfer falls back
to the existing verified plain editor staging; no client implementation, tool
catalog, model instruction or prompt-cache prefix changes.

After lazy box establishment, credential mint/join, client publication, and run
credential materialization overlap. They share no inputs that require serial
execution. All started operations settle before any error is propagated or setup
ownership is released, with the previous serial error precedence. Rig and
repository setup still wait for credentials; existing hook dependencies and
renewal registration order stay intact. A fresh download URL is signed at use,
not reused from a potentially old agent-build URL. The recorded intervals overlap
one another as well as model preparation. These are diagnostic events only:
model input, tool schemas, credential scope and selected release bytes do not change.

`bun scripts/bench-post-provision-startup.ts [source-ref]` executes the production
lazy prerequisite block (optionally read from a Git revision) with real local
credential writes, token signing, and client installation. It reports local and
controlled 100 ms transport-delay cases, with cold and warm publication caches.
It never calls a model or cloud provider; injected Git/storage/command latency
is not a measurement of a particular provider.

Eager owned-box platform setup (rig setup, credential hooks and repository
clones) needs nothing from file delivery or the model input, so the worker
starts it once agent preparation finishes and runs it alongside worker file
delivery and model-input preparation; the first model stream joins it before the
provider request. When the runtime delivers files itself, setup still waits for
the prepared input it annotates with unavailable-file notes. Later streams of
the same attempt run the idempotent setup again, and a box rebound while the
early setup ran gets its own setup. The attempt settles a started setup before
it returns, so no setup admission outlives it. Model-visible input and its
order are unchanged.

The periodic warm-workspace snapshot is mid-session durability. The lease
heartbeat must not start it until the first provider request has reached its
transport boundary: before then there is no agent-produced work to protect, and
the snapshot's workspace fence would make first-request sandbox preparation
wait behind maintenance. Turn-end capture and the existing single-flight gate
remain unchanged.

Fleet metrics keep this drill-down identity-free:
`opengeni_turn_worker_preparation_duration_seconds` measures the platform path,
`opengeni_turn_startup_phase_duration_seconds` attributes its bounded operations,
and `opengeni_turn_startup_milestone_duration_seconds` records real cumulative
queue, provider-dispatch, and first-byte SLO samples from the durable turn queue
timestamp. Their labels are limited to the closed provider/backend/outcome and,
where applicable, phase/count/cache vocabularies; session, turn, request,
credential, and content values remain only in authenticated durable events.
The phase metric has only six finite buckets (25 ms, 100 ms, 500 ms, 2 s, 10 s
and 60 s) because it has the most label sets: its quantiles tell a slow phase
from a normal one, not milliseconds apart. Operation durations can nest and
overlap; summing them does not produce a critical path. The cumulative queue
milestone includes time queued behind an active turn and session holds, not just
worker dispatch delay. Likewise, acceptance-to-provider-dispatch excludes only
this turn's own provider think time: earlier turns' provider and tool work can
occur while this turn waits.
Correlate a slow turn's start with its predecessor's completion and historical
queue-hold evidence before attributing these samples to platform saturation.
The per-request pre-dispatch metric has a different boundary and does not
include that earlier work. Histogram quantiles cannot be subtracted to recover
a per-turn preparation duration. Initial session creation adds content-free
`api.session_create.authorization|body_read|site_origin|connection_prewarm|core_create|response_projection`
child spans within the existing HTTP span. Authorization still precedes body
handling and creation; response policy projection remains outside the create
rejection envelope, after committed creation. `connection_prewarm` runs after
every route check and before creation: it asks the API's pool to have open the
connections the response reads will use together (12 for a full Session
response, 7 for the compact one, never past the pool maximum), so the missing
ones open while the create runs instead of each response read waiting for its
own connection after the commit. It sends only `select 1`, waits at most
25 ms for the idle connections it touches, never fails the request, and does
nothing on a pool that already has enough. Core children
`workspace_read|model_catalog_initial|default_model|model_catalog_effective|capability_settings|initiator_freeze|allowance|shell_insert`
attribute existing pre-initialization reads and admission work, including both
keyed and unkeyed shell insertion. Conditional work emits a child only when it
runs: an explicit model omits default resolution, while Site origin without
headers does no persistence work. These boundaries do not cover every internal
selection check; gaps and parent/child spans must not be added as sequential costs.
Fresh model selection overlaps the existing policy/readiness batch with independent
Claude catalog metadata reads on pooled connections. Subscription activation still
joins its exact subject's readiness read; both batches are observed before admission
continues, with input-batch errors taking precedence. Transaction handles retain
serial batch ordering. No mutable authority is cached or query omitted; removed
serialization is structural evidence, not measured first-token savings.
The existing
`core.session_start.initialize|event_fanout|workflow_wake|session_reload`
children still cover atomic initialization, post-commit fanout,
immediate workflow signal plus wake-ledger acknowledgement, and response reload.
The initial turn, authority, event log and wake outbox still commit atomically
before either notification. Create then answers once that commit and the response
reload finish: initial live fanout and the immediate durable-revision workflow
wake start right after commit but run detached from the request, so Temporal
latency delays only when the run starts. A failed or lost immediate wake leaves
the outbox revision owed, and the control worker's wake dispatcher delivers it.
Wake-ledger acknowledgement stays after signal acceptance, and ordinary fanout
transport failures remain best-effort. Durable SSE replay handles later committed
events arriving ahead of initial live fanout. Worker child phases
`services_initialization`, `claim_catalog_read`, `claim_atomic`,
`claim_session_read`, and `claim_capability_settings` separate startup work
before durable `turn.started`; provider/backend labels remain `unresolved`
until the existing reads establish them. `learning_policy_freeze` and
`attachment_authority_projection` cover the existing work after that start but
before the historical worker-preparation timer. Service initialization precedes
the execution root and claim timer; its completed span is backdated beneath
the root, not evidence that it ran after the claim. These observations add no
database reads or event publications, do not join telemetry exports, and leave
historical metric boundaries intact. Missing observations are not zero durations.
`session_mcp_settings` is a bounded child within runtime preparation. With a
configured credential key, its independent exact-attempt policy and fresh
server-credential reads overlap on root-pool connections; both settle before
settings or credential provenance are exposed, retaining policy-error priority.
Transaction handles and the missing-key metadata path retain serial ordering.
No read, approval fence, credential refresh or model/tool authority is omitted.
After successful exact claim ownership, session reload and capability settings
overlap as fresh reads in separate root-pool RLS transactions; neither uses the
other's result. Both results still precede credential selection, accepted-policy
installation, allowance checks and durable turn start. This read join is fail-fast:
the first observed error can replace the prior serial diagnostic priority, and a
read-only sibling may retain its pooled connection/shared tenancy lock until it
finishes, but cannot start tools, publish events or continue downstream authority.
Neither overlap establishes a measured latency saving without matched live spans.
The historical `model_sdk_serialization` phase is Codex-only:
it runs from the worker checkpoint immediately before `runtime.runStream` to
the Codex `transport_entry` callback. It includes SDK runner/tool/input
preparation, not just JSON serialization CPU time. When reported,
`model_prepare_runner_before_mcp_tools` spans the runtime observer's start to
the beginning of its first MCP tools snapshot; waiting for deferred catalog
preparation inside tool resolution therefore appears in this runner gap.
These spans overlap model-request preparation and must not be added to it.
For generic fallback request events, including credits-billed Azure, the optional
`initialWireDispatchedAt` field on the existing first-byte or terminal event is
the first underlying fetch-entry clock of this worker attempt, after required
admission/audit and request-capture setup. It is observed synchronously, immutable
across retries and later tool/model requests, and matched to the event's provider,
dispatch, attempt and execution identity. It is not the time bytes leave the
kernel or reach the provider. The historical `provider_dispatch` milestone
remains the durable started-audit checkpoint, not this post-audit fetch clock;
no old phase or duration boundary changes. The field adds no awaited work or
event publication. Native Codex/Xai request events and transports bypassing
`instrumentedModelFetch` do not publish it: their separate physical request
identities are not inferred from this generic observer. Absence is unsupported
or unobserved, never evidence of a zero startup duration. Comparing its worker
wall clock with database event times still requires accounting for clock skew.
A definite path miss answering a read-only first routed sandbox
operation (usually repository skill discovery listing an absent
`.agents/skills`) records the `model_prepare_sandbox_first_routed_*` phases as
completed; the per-operation sandbox metric keeps its separate `not_found`
outcome, and writes never qualify. `runtime_stream_initialization` measures the enclosing runtime
entry, not provider network dispatch. Background MCP connection/catalog work
starts immediately but does not gate the first request; its measurements use
`opengeni_tool_background_preparation_duration_seconds` instead of startup
phases. Required and best-effort connections can also run concurrently.
A model call to one of the attempt's own sandbox tools (`exec_command`,
`write_stdin`, `apply_patch`, `view_image`) dispatches without waiting for that
background work; every other function call, and tool search, still joins it.
A Codemode request from such a command waits at the API (up to 25 seconds, while
its attempt is still active, under both clients' 30-second request timeout) for
the attempt catalog instead of answering not-ready, and the TypeScript client
asks again on a not-ready answer within 30 seconds in all (not after a request
the API already held for its wait); a background
preparation that failed meanwhile fails the turn with its error at the next
model request. Each worker also keeps remote MCP
servers' tool lists across turns, keyed by workspace, credential subject, server
configuration and URL, resolved connection and a digest of the exact request
headers the live setup sent; every turn still connects live, so a revoked or
changed credential never reaches a cached list. An entry is refreshed in the
background after a minute and dropped after ten, or at once when a call to one
of its tools fails (thrown or as an error result).
`opengeni_mcp_tool_list_cache_lookups_total{outcome}` counts hits and misses;
`OPENGENI_MCP_TOOL_LIST_CACHE_ENABLED=false` lists every server live on every
turn. A malformed entry in a remote list is left out (or loses only its
`outputSchema`) and the rest are kept; a list that is still unusable is counted as
described under [Lost tool lists](application-observability.md#lost-tool-lists).
The database returns a milestone receipt only when the current transaction
inserted the first canonical current-association checkpoint, so ordinary
attempt recovery and callback replay cannot deterministically double-count it.
That decision is a per-turn ledger, `session_turn_startup_milestones` (one row
per turn, milestone, outcome; migration 0318): the event-append or settlement
transaction performs `insert ... on conflict do nothing returning` for each
checkpoint it inserted, and only a returned row is a receipt, measured from the
turn's durable `created_at` to the canonical event's own `occurred_at`. It
never re-reads the turn's `session_events` rows, so the cost is O(1) per model
request instead of O(events in the turn) inside the transaction that holds the
workspace inference-control row. The terminal failed first-byte outcome is
fenced on ledger state (a provider-dispatch row exists and no completed
first-byte row exists). A turn whose `turn.started` was already durable before
a ledger-aware writer touched it (in flight across the ledger rollout) is
sealed once with `pre_ledger_history` sentinel rows after one bounded probe for
an earlier current `turn.started`, and emits no further startup receipts rather
than re-observing a checkpoint with a duration equal to its age.
A terminal `turn.failed` after provider dispatch contributes one bounded failed
first-byte sample only when the logical turn produced no canonical byte in any
attempt. A recoverable pre-byte attempt and a later tool-loop failure after a
byte therefore cannot downgrade the logical startup outcome; successful
first-byte latency remains a separate completed series. Prometheus observation
is still an in-process, at-most-once side effect after the database commit: a
process crash in that COMMIT-to-observe window can lose a sample. It is not
transactionally exactly-once; a replica-safe Postgres-backed metrics projector
would be a separate observability architecture.

Provider request lifecycle diagnostics are synchronous, bounded, and best-effort. Codex reports `headers`, `first_byte`, and one semantic `terminal` phase; SuperGrok reports the equivalent `headers`, first valid SSE event, and terminal phases plus valid-event count/gap telemetry. Terminal outcomes are `completed`, `failed`, or `timed_out`. The worker maps these to `opengeni_model_request_phases_total{provider,phase,outcome}` and `opengeni_model_request_phase_duration_seconds{provider,phase}`. SuperGrok additionally exposes `opengeni_model_requests_inflight`, `opengeni_model_request_oldest_no_event_age_seconds`, `opengeni_model_request_stream_events_total`, and `opengeni_model_request_stream_event_gap_seconds`, all with provider-only labels. Provider ids come from the resolved provider registry; request ids, model bodies, credentials, session ids, and token content are not metric labels.

When Codex request custody is unknown, the terminal `turn.failed` event retains
the underlying failure in `detail` when available. The governing code remains
`subscription_core_request_outcome_unknown` with `retryable: false`; diagnostic
text never grants replay authority. The detail belongs only in the
permission-controlled session event, not logs or telemetry.

To locate one worker execution, derive
`turnExecutionTelemetryKey(workspaceId, sessionId, attemptId)` from
`@opengeni/observability` using authorized session and attempt records. The
domain-separated opaque key appears as `correlationId` on the
`worker.run_agent_segment` root and its `worker execution started` log; the log
also carries `traceId` and `spanId`. Query the trace store by that correlation
attribute, or follow the log's trace ID. Each recovered execution attempt has
its own key. Raw IDs are not exported, and this key is never a metric label.
The start log records an execution invocation, not a successful turn claim.
The existing completed `worker.prepare.claim_and_policy` span also carries the
validated opaque key. Once exported, it makes an active execution searchable
without waiting for its root to end. Claims that have not completed and export
latency remain explicit limits; this does not enable ordinary stdout retention.
Missing traces may reflect sampling or retention; the durable session timeline
remains authoritative. This linkage does not retroactively identify old traces.

Codex joins request custody settlement before exposing a parsed provider failure
to the worker's recovery classifier, including a final buffered event without a
trailing blank separator. A pending or failed custody write never becomes replay
permission; audit failure on these paths preserves the original provider diagnostic.

Codex EOF classification waits for the SSE parser's final buffered block, including
a valid terminal without a trailing blank separator. Raw transport EOF is not
itself a failed response. Missing or failed semantic terminals remain failures;
the per-attempt audit fence still permits exactly one terminal outcome.

Native diagnostic observers run before the existing awaited
`agent.model.request` durable audit callback and cannot block or change it.
Durable append/publish fencing and ordering therefore remain the source of audit
truth. Every provider path first awaits a mandatory reconciliation of the SDK's
complete prior history at the follow-up request boundary. A provider can
therefore consume a completed tool batch only after its call/result pair is
replay-safe; the first request has no prior model/tool history to append.
When a Responses terminal omits its output array, completed stream items are
reassembled by numeric `output_index`; sparse provider positions are compacted
to the observed items rather than treated as missing output, while duplicate
indices still fail closed.
For generic providers, an attempt-local async context awaits the initial durable
`started` checkpoint at the literal pre-fetch boundary; the first request's bytes
cannot reach the wire first. Each request, including AI SDK / AI Gateway follow-up
calls after tools, emits its own `started`, `first_byte` and terminal event.
Only the enclosing startup preparation receipt is once per attempt; its latch
must not suppress later request lifecycles. Follow-up started/first-byte
observations use the ordered background event lane: they do not add a pre-fetch
write wait. Queued observations share batches and the next awaited checkpoint;
completion shares the canonical usage/response transaction when usage exists.
Activity finalization joins outstanding delivery. Background observation failures
remain best-effort, like startup progress receipts, while every call still awaits
its required history/admission checkpoint. See [agent-step latency](design/agent-step-latency.md)
for the response/tool transaction boundaries and recovery invariants.
Model-preparation `started` is durable before
`runStream` is invoked, including an immediately-calling native transport. A
semantic terminal is latched before downstream stream cleanup; if the consumer
cancels after parsing it, the audit remains `completed` rather than producing a
misleading trailing `failed`. Actual provider failure/incomplete/error,
transport failure, timeout, or caller abort remains failed/timed out. SuperGrok
persists only `started`, `headers`, `first_event`, and terminal checkpoints—not
every streamed event—and the terminal checkpoint carries bounded event-count,
last-event-type, last-progress-duration, and silence facts. An HTTP 200 SSE
error/failed/incomplete terminal is not forwarded into the Agents SDK; the
transport throws the bounded exact provider message. Rate-limit/capacity
refusals are marked 429 and enter the durable same-turn waiter; other
terminals persist that diagnostic on `turn.failed`. Lifecycle audit stays
metadata-only; worker stdout stays sanitized.

An already-paused session can receive Pause with a new idempotency key to re-arm
its own settled interruption's missing quiescence wake. This preserves control
revision and paused admission; the existing worker still proves exact activity
settlement and writer quiescence. Replaying the same key adds no wake revision.

## Debug context capture

The session Context inspector reads the latest attempt-fenced capture. The runtime
observes the final HTTP body inside `instrumentedModelFetch`, after Responses/chat
conversion and Codex, SuperGrok or gateway normalization. It stores the original
JSON string, including instructions, tools, input and settings; it never rebuilds
conversation content from events or current configuration. Dispatch proves an
outbound body, not provider acceptance or expansion of server-side state.

Streaming bodies are teed only when capture is enabled, capped at 4 MiB, and
cancelled with a failed/aborted transport. Inspection and persistence do not block
inference. Oversized/unsupported bodies produce an explicit unavailable receipt;
historical SDK-prefix captures and non-HTTP transports are labeled incomplete.
Capture ordinals are reserved before reading, so a slower older upload cannot
replace a newer request. The existing 16 MiB snapshot storage limit still applies.
A model request's SDK-prefix capture is recorded only when its transport does
not capture the wire body: the transport supersedes it at dispatch, and
otherwise it is delivered once the request is dispatched (its response or
first substantive stream event) or fails. Recording both only wrote a
snapshot the wire capture replaced at once, and the content only it named
(the SDK's instructions and tools) was collected and written again on later
requests.

Section and item token counts are character-based estimates, not provider usage.
Instructions display as the captured string without reconstructed sub-sections. Media, encrypted state and provider overhead have no exact local count.
The UI never substitutes the latest session usage event for usage of this exact
capture. Headers (including provider credentials) are outside the body capture.

The context browser shows 30 item previews per page and searches the full readable
captured content. Detail views read continuously, virtualize large text internally, support full-text
Find, and preserve full content for copying. New captures wait for an
explicit Load latest action while a user inspects an existing request. This is the
last captured model request, not an archive of the entire session.

### Chat details summary

`GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` (SDK
`getSessionDetails`) feeds the chat Details panel from stored data, with no
model calls, and is readable by exactly those who can read the chat. Each value
the server cannot know honestly is null.

- `context.usedTokens` is the session's `lastInputTokens`: the provider-reported
  input tokens (cached included) of the latest terminal model response. Null
  before the first response and after a context transition clears it.
- When the worker captures a provider request it keeps a content-free summary
  of it (`ModelContextUsageSummary`): the run's context window, its effective
  auto-compaction threshold and the request's local estimates by part
  (instructions, tools, skills, conversation, tool results, files, other),
  from the one parse the snapshot already makes. Items the text estimate
  cannot measure get a nominal size (images and documents a typical size,
  on every provider's block types, encrypted reasoning by its length).
  Reasoning from turns before the latest user message is left out when the
  model does not render it (`reasoning.context: "current_turn"`, or OpenAI
  reasoning models before GPT-5.6 without `all_turns`). Tool definitions
  loaded by tool search count as tools, and a Chat Completions system
  message's skill catalog counts as skills. Parts are stored as a number array in a fixed id order
  (`SESSION_CONTEXT_PART_IDS`); readers ignore trailing values they don't
  know. The summary is recorded on that response's
  `model_call_facts.context_summary` together with the provider-reported input
  tokens that become `lastInputTokens`, in the same usage write.
- The read takes the latest fact row with a summary, one small row by the
  (workspace, session, occurred) index. Window, threshold, parts and
  `capturedAt` come from it only when its recorded input tokens equal
  `usedTokens`, so they never describe another request or model; parts are
  then scaled to `usedTokens` exactly, every part by the same ratio, and
  listed largest first. An unpaired result (its summary lands just after the
  count) is cached for 2 seconds only. A body that continues server-side state
  (`previous_response_id`, `conversation`), an unavailable body and calls
  recorded before migration 1943 have no parts.
- `connections` counts the chat's effective connectors (built-in Opengeni
  servers excluded) and those with an account of the reader, or a shared one,
  that needs reconnecting, using the same pairing as the turn's reconnect
  notice (`mcpAccountsNeedingReconnect`).
- `instructions.active` counts the workspace instruction-policy layers (or the
  legacy workspace instructions) the latest recorded model call applied, plus
  the chat's own instructions.
- `knowledge.scopes` lists what the chat's agent can search: none without
  `knowledge_search` among its resolved tools (through the opengeni server with
  the documents:search permission, or the docs server, as a new chat is given
  it), otherwise organization and workspace Knowledge, plus the owner's
  personal Knowledge in an Only me chat. `knowledge.active` is the number of
  scopes.

The API memoizes a computed summary per reader for ten seconds, keyed also by
the latest input tokens and tool-policy version; authorization is checked on
every request before the memo is consulted.

### Operational notice and attachment replay stability

Runtime internal context is labeled as an Opengeni turn-scoped operational notice.
History reconciliation persists these notices at their original positions,
including when replayed for remote compaction. Their status is historical on
later turns; current authorization and tool availability remain independently
enforced. Other unscoped synthetic system messages remain excluded.

The notice also carries how changes made with app actions run in the chat
(`permission-mode.ts` in the worker): full access is on, approvals are on, or
full access is off. The line is decided from the live history and the current
grant: it is sent when the live history has none (a new chat, or after a
compaction) and when the mode changed, never repeated in every turn. Approvals
are not mentioned in a chat without the app action tools or in a turn where
nobody can confirm, but a live line that says full access is on is always
followed by one that says it ended. The line only informs the model; every call
is still checked when it is made. Without a readable mode the turn runs without
the line.

Attachment receipt text derives only from the durable file reference and mount
directory. Resolving or renaming live file metadata does not rewrite that text,
and losing it does so only as described below. Active image bytes still require
current authorized metadata and checksum-valid content; compacted attachment
catalogs remain receipt-only.

Only uploads marked as pasted text qualify for inline text. At first projection
the worker allocates half the effective input threshold at three bytes per
token per message, subject to the inline limit. New pastes use the remaining
history allowance (four such budgets) in message and attachment order. A
paste that does not fit gets the existing read-from-file receipt. Neither a
newer paste nor a changed threshold can displace or promote a prior choice.
After verifying bytes and before returning model input, the worker pins just
`inline`, `receipt` or `file` (ordinary file fallback) by attachment index in
`session_history_items.pasted_text_projection` under the live attempt fence.
Pins are not grants. Replay checks access and integrity again; a failed read of
previously inlined bytes must not silently substitute a different message.

New attachment rows start with an empty map. Rows with null metadata predate
pinning: the worker adopts the old newest-first allocation over those rows
alone, before admitting new pastes. This retains the previous rendering under
unchanged settings and access; the old worker stored no decision from which to
recover a different historical threshold. Old workers do not honor pins during
a mixed rollout. Revision 1's wire formats are unchanged; only admission for
new occurrences changes. See [prompt epochs](prompt-epochs.md).

Per-turn file attachments never change the system instructions. The modular
contract has no attachment module, and the SDK renders nothing from the
sandbox manifest into them (`manifestInstructions: false`), so neither the
turn's files nor files a resumed sandbox's manifest state still holds from
earlier turns reach them; the session still materializes the full manifest.
The workspace filesystem layout history item lists no files either
(`workspaceFilesystemLayout`). Everything the model
needs about the turn's files (paths, sizes, how to change one, contents are
data, an earlier attachment belongs to a request only when that message refers
to it) is in the turn's "Attached files are available in the sandbox" notice,
which follows history and is persisted with the turn. A turn with a file
therefore shares the cached prefix of a turn without one and only the
attachment tail is uncached.
The notice lists every file mounted for the turn, including files supplied as
session or API resources rather than attached to the message, each once; a
mounted file the requester cannot read is left out without failing the turn.
A file that could not be copied to where the commands run is left out too: only
the "could not be copied into the sandbox" notice names it, with its file ID and
the reason (`unavailableSandboxFileIds`).
The receipt-format change incurs a one-time prefix change for existing histories.
One exception: when this turn's file-authority lookup does not return an active
reference (another participant's file in a shared session, or a file that is no
longer available), its receipt says the file is not available to the current
requester, without guessing which, and gives no download instruction. The model
then neither attempts a failing fetch nor reports the file as deleted. The
authority boundary is unchanged. The text is stable across retries and
compaction for one requester, but it differs between requesters with and
without access, so a requester switch in a shared session (or a file losing
availability) changes that history item and the prompt prefix after it.
Compacted catalogs and callers without an authority resolver keep the
reference-only receipt.

Service turns without a human file subject read shared attachments under an explicit
null subject, clearing inherited private-file authority for that lookup. The reader
restores the caller’s scope afterward; private and Drive-protected files still
require their independent authority.

Accepted private session uploads additionally use session-specific read grants,
including for service continuations. Realtime and ordinary human admission share
that transaction boundary. Original owner and provider ACLs remain separate;
see [Session attachments](session-attachments.md).
