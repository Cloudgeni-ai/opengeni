# Requests a finished attempt left on its sandbox

Finalization and how unanswered platform requests stop holding a box. Part of the [run lifecycle](../run-lifecycle.md).

## Finalization and leftover requests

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
long. A closed attempt admits nothing new, and every request a worker sends
to a provider ends with its own request timeout well inside that window. So
`reconcileSessionAttemptQuiescence`, before it evaluates the attempt, settles
every one of the attempt's own requests `rejected`
(`settleExitedWorkerAdmissions`) only when all of these hold:

- the caller proved through Temporal that the attempt's exact activity is
  settled;
- the attempt closed `interrupted_recoverable` through its own
  `worker_shutdown` recovery request, or by worker death, with no Pause/Steer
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
