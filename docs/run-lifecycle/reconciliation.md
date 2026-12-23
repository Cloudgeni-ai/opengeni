# Session wakes and reconciliation

How a chat with work is woken, how a lost wake is repaired, and the operator tools for old stranded work. Part of the [run lifecycle](../run-lifecycle.md).

## Session-work reconciliation (lost wakes)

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
on purpose (keep-live, a repeating automation in it, a site sign-in). Otherwise
it marks the tree archived at once: new messages, steers and agent sends are
refused, and machine inputs are settled like input to a cancelled chat. Running
work is left alone for the ten-second Undo window, so Undo returns the chat
exactly as it was. When the window ends, a delayed workflow retires the tree's
one-time automations, pauses active goals, and cancels running work as the
person who archived it (native cancel, so background commands are asked to stop
through the existing durable settlement protocol). The idle-session archive
then stores the chat as soon as nothing runs. Repeating an Archive changes
nothing. See [session storage
lifecycle](../session-storage-lifecycle.md#archiving-a-chat).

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

## Wake delivery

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
