# Tool calls: receipts, approval, Codemode and loops

How tool calls and results are recorded, recovered and bounded, and what happens when they repeat or fail. Part of the [run lifecycle](../run-lifecycle.md).

## Codemode recovery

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

## Pending calls, receipts and results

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
[server contract](../mcp-surfaces.md#reporting-rejected-arguments-from-an-mcp-server).
The `OpenGeniMcpToolFailureRatio` alert leaves `rejected` out of both the failures
and the total. `tool` is bounded (`mcpToolMetricLabel` in
`packages/runtime/src/metrics.ts`): it is the tool name only for a verified
first-party server calling a name in the fixed first-party catalog, and the
single value `external` for every connector, API-integration, Codex Apps, and
custom tool. `origin` is `customer` for a server a customer attached and
`platform` otherwise (see
[application-observability.md](../application-observability.md#our-tool-servers-versus-customers)).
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

## Parallel calls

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

## Approval and ambiguous side effects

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
[`company-brain-write-routing.md`](../company-brain-write-routing.md).

Task-tree authority locks root and addressed sessions in UUID order with
`FOR NO KEY UPDATE`: sibling mutations still serialize, but foreign-key
`KEY SHARE` checks can proceed while child activity finalization holds the
workspace activity counter. Exact turn/attempt and visibility fences remain
unchanged (`0542_task_note_root_lock_mode.sql`).

## Repeated identical tool calls

A model can get stuck calling one tool with the same arguments over and over
while nothing changes. `installRepeatedToolCallGuard`
(`packages/runtime/src/repeated-tool-call-guard.ts`) wraps every function tool
of the turn's agent, its clones, and tools bound by name. Once one exact call
(same tool, same arguments in any key order) has returned the same result 8
times in a row, an identical call started within 30 seconds of the last one
that ran returns a short notice as its result instead of running, and the run
continues. A changed result restarts the count, so calls whose results change
are never affected; polling slower than 30 seconds always runs. The notice is
the call's ordinary tool result, so it is recorded with the turn's other
results; there is no separate event.

## Failing tool-call loops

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
