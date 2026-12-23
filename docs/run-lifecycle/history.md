# Conversation history, events and attachments

The stores behind a chat, context limits and compaction, event reads, media and attachments. Part of the [run lifecycle](../run-lifecycle.md).

## Externally owned history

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

## Reading events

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

## Context limits and compaction

Claude's exact serialized-byte preflight and a first pre-stream HTTP 413 use
the same activity-local checkpoint boundary. One durable logical-turn allowance
survives attempt replacement; a byte-fitted earlier prefix becomes a checkpoint
and its complete latest suffix remains active. A second size rejection stops
instead of replaying tools or looping. The checkpoint uses the ordinary Claude
serializer too; see [Claude byte recovery](../context-compaction.md#claude-request-bytes-and-image-heavy-recovery).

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
summaries. See [context compaction](../context-compaction.md#portable-responses-identity-regression).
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
[`context-compaction.md`](../context-compaction.md)).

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
[`context-compaction.md`](../context-compaction.md).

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
   [`image-generation.md`](../image-generation.md).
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
   [model-visible discovery results](../knowledge.md#model-visible-discovery-results).
   A local MCP bridge may also supply its own model-visible copy through
   `LocalMcpBridgeServer.projectModelToolResult` (the Gmail bridge's compact
   mail cards, see [Gmail](../gmail.md#model-visible-results)); it runs before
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
   every unrelated RunState field remain intact. Provider predeclared-port arrays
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
   `turn.completed` (see the `wait_for_input` boundary in
   [settlement](settlement-and-goals.md)).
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
sees the same notes. Omitted images are not read from storage, canonical
history keeps their markers, and user attachments and native
`computer_call_result` screenshots are not affected; Opengeni's own
`interaction__browser_*` and `interaction__computer_*` screenshots are function
results and are omitted like any other
(`omitOlderHistoryImages` in `apps/worker/src/activities/retained-screenshots/history-omission.ts`).

Recording excerpts (`recording_audio` and `recording_frames`, see
[recordings](../recordings.md#recordings-for-the-chats-agent)) use the same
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
[`image-generation.md`](../image-generation.md).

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
settles it as cancelled. Canonical: [`human-input.md`](../human-input.md).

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
compatibility window. See [session activity transaction IDs](../session-activity-xid.md)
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
[search record forms](../web-search.md#hosted-evidence-across-tool-calls)).
Canonical hosted records remain unchanged. Missing legacy includes cannot be
reconstructed; sources alone cannot supply page facts, and native citations are
not guaranteed. See [hosted evidence across tool calls](../web-search.md#hosted-evidence-across-tool-calls).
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
the exact active reasoning/compaction row IDs and the current turn's latest
RunState receipt containing opaque artifacts that participated in the rejected
request as provider-invalid.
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
or a saved approval RunState. Responses consumes canonical protocol history with
narrow request-local compatibility projections. Included hosted-search evidence
is projected into bounded untrusted historical facts on every API; Chat Completions
also receives a request-local transcript view for item types its wire protocol
cannot represent. Historical `tool_search` and other
tool call/output pairs are completed facts, not authorization to execute again.
The projection is discarded after the request. Portable sessions may switch
between supported providers; `remote_v2` sessions remain Codex-only.

## Operational notice and attachment replay stability

Runtime internal context is labeled as an Opengeni turn-scoped operational notice.
History reconciliation persists these notices at their original positions,
including when replayed for remote compaction. Their status is historical on
later turns; current authorization and tool availability remain independently
enforced. Other unscoped synthetic system messages remain excluded.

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
new occurrences changes. See [prompt epochs](../prompt-epochs.md).

Per-turn file attachments never change the system instructions. The modular
contract has no attachment module, and the SDK renders nothing from the
sandbox manifest into them (`manifestInstructions: false`), so neither the
turn's files nor files a resumed sandbox's manifest state still holds from
earlier turns reach them; the session still materializes the full manifest.
The workspace filesystem layout history item lists no files either
(`workspaceFilesystemLayout`). Everything the model
needs about the turn's files (paths, sizes, read-only handling, contents are
data, an earlier attachment belongs to a request only when that message refers
to it) is in the turn's "Attached files are available in the sandbox" notice,
which follows history and is persisted with the turn. A turn with a file
therefore shares the cached prefix of a turn without one and only the
attachment tail is uncached.
The notice lists every file mounted for the turn, including files supplied as
session or API resources rather than attached to the message, each once; a
mounted file the requester cannot read is left out without failing the turn.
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
see [Session attachments](../session-attachments.md).
