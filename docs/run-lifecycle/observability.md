# Request observability and debug capture

Startup and model request timing, fleet metrics, the Context inspector and the chat details summary. Part of the [run lifecycle](../run-lifecycle.md).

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
Operation durations can nest and overlap; summing them does not produce a
critical path. The cumulative queue milestone includes time queued behind an
active turn and session holds, not just worker dispatch delay. Likewise,
acceptance-to-provider-dispatch excludes only this turn's own provider think
time: earlier turns' provider and tool work can occur while this turn waits.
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
described under [Lost tool lists](../application-observability.md#lost-tool-lists).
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
its required history/admission checkpoint. See [agent-step latency](../design/agent-step-latency.md)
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

## Chat details summary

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
