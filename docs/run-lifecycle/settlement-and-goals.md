# Settlement, waits, child results and goals

How an attempt closes, what a yielded or idle turn commits, and what makes long runs continue. Part of the [run lifecycle](../run-lifecycle.md).

## Claim, interruption and settlement order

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

## Attempt fences and the event-order check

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

## Idle completion and child results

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

A child may report idle before its turn-end workspace review. The early report
commits with the parent input and durable wake; live notifications run after
commit. A failed insert leaves the workflow to report after review. Pending
keys stay fixed for older reapers that acknowledge by row ID. Capture advances
the delivered outbox key in the same commit as the revision, so a worker restart
cannot split those writes. A recovering control worker also recognizes a
previous worker's obligation across review, metadata, background output and
rejected callbacks, but not across new work or wait settlement. Recovery checks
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

## Waiting for input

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
text is only Anthropic's summary, see [model providers](.././model-providers.md)),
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
