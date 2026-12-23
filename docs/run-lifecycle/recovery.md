# Recovery, capacity waits and worker restarts

Provider failures, subscription and sandbox capacity, database outages, worker deaths and Try again. Part of the [run lifecycle](../run-lifecycle.md).

## Subscription failover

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
See [the subscription contract](../subscription-accounts.md) and
`apps/worker/src/activities/agent-turn/subscription-serving-capacity.ts`.

## Database outages and unavailable owners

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

## Recoverable conditions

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

## Provider failures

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
provider code and type as `providerErrorCode` / `providerErrorType`. The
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
or transport timeouts; otherwise `unavailable` / `rate_limited`), and every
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
[deployment](../deployment.md)) is not given one: the cold election returns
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
[deployment](../deployment.md), "Free compute bounds"). The lazy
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

## Retry budgets and capacity waits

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
race without repeating the fleet-wide fan-out four times. Other retryable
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
[`codex-subscription-rotation.md`](../codex-subscription-rotation.md).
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
[`supergrok-subscription.md`](../supergrok-subscription.md).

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

## Paced release of parked turns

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

## Worker restarts and route changes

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

## Worker death and Try again

Resource-based turn workers use that exact graceful path only as emergency
memory protection. Temporal's cgroup-aware slot tuner closes new admission at
`OPENGENI_TURN_WORKER_TARGET_MEMORY_USAGE`; reaching that target is ordinary
backpressure and does not restart a worker. An admitted long-running turn can
still retain native or external memory afterward. After each terminal model
response is durably reconciled into exact conversation truth, the worker
schedules one process-wide forced GC on a later task when JavaScript heap or
external memory has reached 512 MiB. Concurrent response checkpoints coalesce,
and collection runs at most once per 30 seconds. This does not trim history,
recycle the worker, or restart an activity: active turns and all exact context
they still own remain strongly reachable while completed request serialization
and stream buffers can be reclaimed. The worker also samples the
most pressured finite process cgroup or ancestor, falling back to whole-host
`MemAvailable` only without a finite cgroup. Process RSS pressure receives a
bounded asynchronous GC opportunity first. Only if the authoritative scope
stays at or above the separate
`OPENGENI_TURN_WORKER_EMERGENCY_MEMORY_USAGE`
for `OPENGENI_TURN_WORKER_MEMORY_GUARD_SUSTAIN_MS`, the worker stops polling via
its ordinary lifecycle drain; the sampling cadence is
`OPENGENI_TURN_WORKER_MEMORY_GUARD_INTERVAL_MS`. This is neither an activity
timeout nor a hard kill: conversation truth, pending side-effect receipts, and
outcome-unknown settlement retain their ordinary authority
([tool calls](tool-calls.md), [history](history.md)), and a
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
projection carries it only as one of those four literals. Every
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
