# Turns: acceptance, claim and execution

What a turn is, what its acceptance freezes, how the queue works, how it is claimed, and what keeps it running. Part of the [run lifecycle](../run-lifecycle.md).

## Allowances and admission

Workspace/member [usage allowances](../usage-allowances.md) reuse edge admission,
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

## What a turn is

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

## Internal updates and safety refusals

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

## Initiators and connections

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

## The prompt queue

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
[`context-compaction.md`](../context-compaction.md)). Pause stores only the open-suffix sentinel; the
approval/run-state serving envelope still rejects leftover SDK heaps above 3 MiB,
65,536 nodes, or 32,768 properties so they cannot enter a serving worker. A missing or malformed Temporal task-queue stats
object is a failed read and makes the capacity sample stale; it is never
normalized into a fresh zero backlog. The release target remains at most
50 MiB incremental RSS per active turn. A production read-only forensic
fingerprint over 3,823 sessions exited 137 inside a 1 GiB serving API pod; heavy
forensics and density profiling therefore run only in a bounded non-serving
execution class and never in API or turn-worker serving pods. See
[`deployment.md`](../deployment.md) for the reproducible density harness.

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
[`work-discovery.md`](../work-discovery.md) for the complete authority, ranking,
mutation, and rollout contract.

## Inherited settings, claim and incompatible work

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

## Subscription work, messages and policy

SuperGrok/xAI connected-subscription work separately freezes an identifier-free
`workspace | user` provider-account authority snapshot. Workspace is the
default shared pool. User scope is explicit/private and remains bound to the
exact initiating human. Send, Steer, edits, children, goal continuations,
schedules, compaction, and internal updates copy only their exact causal
snapshot; runtime never substitutes the session creator, current browser user,
worker identity, or another member's account. See
[`supergrok-subscription.md`](../supergrok-subscription.md).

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
See [durable agent inputs](../durable-agent-inputs.md).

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

## Learning policy and attempts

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
See [`knowledge.md`](../knowledge.md) for storage, migration and review.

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

## No default run limits

**Runs have no default length limits, by design.** What the SDK calls "turns" are model
calls; `OPENGENI_AGENT_MAX_MODEL_CALLS_PER_TURN` exists but defaults to
effectively unbounded. There is no continuation cap and the agent activity's
Temporal timeout is measured in days, not hours. Opengeni is built for agents
that legitimately run for a very long time. Budget/admission policy and
explicit goal completion or pause bound execution; Opengeni does not infer
"no progress" from tool/event shape. Do not reintroduce default count- or
duration-based caps on legitimate run length; fix the pathology instead.
A turn whose tool calls all fail is such a pathology; see
[Failing tool-call loops](tool-calls.md#failing-tool-call-loops). Any successful call resets that stop, so it never caps a working run.
