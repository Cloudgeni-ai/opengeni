# Opengeni architecture reference

> Setup: [`../AGENTS.md`](../AGENTS.md). Documentation index: [`README.md`](README.md).

## Navigation

Overview: §2–4/§6; subsystems: §13; updates: §14.

---

Keys/coupons: [providers](model-providers.md), [billing](deployment.md).
Internal grants reuse the private ops ledger operator:
[internal credit operations](internal-credit-operations.md).
Organization subscription plans (runtime catalog, period credit and seats):
[foundation contract](subscription-plans.md). No plan row preserves existing behavior.
`apps/api/src/billing-subscriptions.ts` owns Stripe subscription synchronization;
`billing-subscription-store.ts` composes the accounting seams in one org-fenced
transaction. `/v1/billing/subscription/*` and webhook plan writes are default-off
behind `OPENGENI_SUBSCRIPTION_PLANS_ENABLED`; prepaid credit billing is independent.
Owner-opted automatic top-ups use a separate default-off, tax-inclusive capped
PaymentIntent journal; see [automatic credit top-ups](automatic-credit-top-ups.md)
for API, recovery, notification integration and receipt-versus-invoice boundaries.
Database funding writes live in `packages/db/src/credit-ledger.ts` and provider
customer reads in `billing-customer.ts`; the root preserves their exports while
automatic top-ups import these focused modules without a root-barrel cycle.
New Free monthly grants share signup credit's live model coverage and use explicit
grant allocations, ahead of other promotions. Pro/Max and existing unrestricted
periods remain general credit. Expiry removes only the monthly grant's own unused
funding. Migration 0845 retains the canonical signup issuer and one-human/one-org
receipt but issues zero money; monthly Free funding replaces new signup bonuses.
Legacy positive receipts remain eligible and retain their balances; no backfill.

Signup challenge verification is owned by `apps/api/src/auth/signup-challenge.ts`.
Promotional funding decisions and proven-machine correlation are separate from
identity/access, with private operator evidence and default-off enforcement.
See [signup abuse protection](signup-abuse-protection.md) for the rolling activation
boundary and accounting semantics.

## 1. Startup

Preflight: `scripts/run-development-stack.ts`; ownership: `scripts/dev-stack-lock.ts`; readiness: `scripts/dev-stack-readiness.sh`.

Turn post-provision timing uses the existing startup events/metrics through
`apps/worker/src/activities/agent-turn/sandbox-startup-phase.ts`. Lazy credential
mint/join, client publication and credential materialization settle concurrently
before owned setup; see [run lifecycle](run-lifecycle.md#agent-loop-request-lifecycle-observability).

Worker pre-dispatch timing, nested phase boundaries and the real-PostgreSQL
comparison harness: [startup round trips](design/turn-predispatch-round-trips.md).
Per-step response/tool checkpoint consolidation and its production-worker
benchmark: [agent-step latency](design/agent-step-latency.md).
HTTP/Temporal first-request measurements, independent metadata overlap and
unchanged-request proof: [turn startup latency](design/turn-startup-latency.md).
Continuation account resolution reuses the claim's locked session connector
configuration, but reads live account authority in the same claim transaction.

---

## 2. Opengeni

External users require live membership/`asUser()`; an organization key holding
`members:manage` creates a missing shared-workspace membership on the user's first
request (`provisionExternalMemberOnFirstUse` in `packages/core/src/access`, never
changing an existing one; SDK per-user workspaces stay single-user).
External workspace routes resolve their organization-local mapping before native
workspace authorization. All native-workspace HTTP middleware shares the same
route-namespace/UUID admission boundary; lookup failures propagate to HTTP
diagnostics rather than being treated as missing workspaces.
HTTP session responses with `Accept: application/json; opengeni-session=chat` use
`apps/api/src/routes/session-chat-response.ts` to omit operator instructions, skill
bodies and the full effective-tool catalog. SDK `client.withSessionResponse("chat")` selects
this signal and compact return types; the default remains the full SDK contract.
The console/mobile and packaged React chat's owned clients opt in and the browser
relay enforces it; public hooks/providers preserve the supplied client's choice.
Clients without the preference retain the full response.
Using `Accept` avoids a new CORS request-header requirement on older APIs. Explicit
`GET .../sessions/:sessionId/configuration` reads retain those fields under
session-control authority; internal runtime/MCP session projections are unchanged.
The dependency-free `packages/contracts/src/browser-response-headers.ts` owns the
browser response-header contract, re-exported by the SDK and shared by API CORS
and the packaged relay. History reads warn once when required headers are unreadable.
Bounded HTTP reads reuse successful workspace admission within the exact
Request and database handle; each caller still checks its own permission.
Session GETs also reuse the existing request-local authority-fact reader, not
host authorization decisions. Writes and long-lived stream reauthorization
read fresh authority. Established external identities use the shared membership
fence and read-only lookup activated by migration 1343; first use keeps the
exclusive provisioning path. Client configuration shares its catalog metadata
and voice-readiness projections within the call, never across requests.
Visibility differs from `agentAccess`; Personal Knowledge follows the verified
active-turn user. Links never merge users.
[Product integration](product-integration.md),
[embedding authority](embedding-authority-internals.md),
[Skills](skills-lifecycle.md), [run lifecycle](run-lifecycle.md).
Skill removal deletes scoped heads/revisions with exact approval/Learning
enforcement, preserving context.

`mcpApprovalPolicies` requires session-control authority. Frozen policies
retain catalog floors, granting no capabilities/credentials.

[Account binding](remote-mcp-credentials.md).

[`resolveTurnToolPolicy`](../packages/core/src/domain/session-tool-policy.ts)
owns turn refs: ordinary work uses session policy; scheduled work retains frozen
selection. Credential-provider targeting/MCP preparation consume these refs,
never omitted-tools queue arrays. Connection-backed MCPs use native authentication, including historical work.
An optional `ToolRef.allowedTools` narrows a connection's catalog and direct calls;
merged refs intersect that ceiling and children cannot widen it. Site and console
turns use identical native authority and tool policies; the surface is provenance,
not a permission profile. Authors can explicitly narrow ordinary chat settings.
Private console Sites may also reach an existing chat only through its owner's
explicit, viewer-bound Site/chat grant. This uses native session routes and
live revocation, not a changed origin or audience; see [Site conversations](site-conversations.md).
Artifact writes use the same native authorization as any other agent session.

New configured sessions persist Knowledge search eagerness through ordinary
`ToolRef.eager` selection at creation; scheduled occurrences freeze that selection
with accepted execution. Existing sessions and accepted executions are not
rewritten. Knowledge search discovery cards are an execution-time model-result
projection, never a history rewrite; programmatic results remain complete.
See [Knowledge discovery](knowledge.md#model-visible-discovery-results).
After a worker claims a turn, its session RLS actor carries the canonical
authority projection's root into preparation and execution. This lets a guest's
worker read its own frozen attempt policies without a human identity or a
viewer-cookie impersonation; other Site roots remain outside that audience.
Published-host guest continuation normalizes legacy tool-less chats through
`apps/api/src/site-publishing/agent-session.ts` before admission: the locked
session update installs only viewer-bound Site data tools, matching permissions
and no sandbox, without restoring workspace defaults or rewriting accepted work.
Workspace members use their live member authority and ordinary new-chat defaults.
Existing stored member settings are never rewritten by the Site host.
Published page connector tools use `site-publishing/page-tool-authority.ts`:
the signed gateway's opaque Site session resolves its live workspace member,
never a fabricated console authorization. Its request-local capability admits
only current-version declared identities through the ordinary tool gateway,
including account selection, approval and targeted live fences. This page
authority is independent of the embedded agent's settings; outsiders receive none.
Published-host Site funding retains a pending-admission token through dispatch.
Its trusted async context locks the conversation before the session writer prefix;
recovery revokes that token and checks the locked canonical queue before refunding,
so delayed enqueue and idle settlement cannot allocate the same funds twice.
Signed callbacks retain accepted initiators; children inherit bounded lineage.
Continuations freeze causal-turn provenance at claim; renewals preserve snapshots
and service principals. See
[`workspace-integrations.md`](workspace-integrations.md).

For managed repository clones, the worker stamps only the authenticated credential
provider's declared Git configuration. The runtime clears ambient helpers before
reapplying that helper chain; explicit native connection bindings remain separate.
Renewable host helpers can therefore keep per-repository token selection through
initial clone, not just subsequent sandbox commands.

---

## 3. Core invariants

Contracts reuse common eager Zod validators from `packages/contracts/src/primitives.ts`
instead of constructing identical primitive instances for every field. Validation
and current application JSON Schema serialization stay unchanged; field-specific
constraints and metadata belong on derived schemas, not a shared registry entry.
External serializers explicitly using `reused: "ref"` can now emit shared primitive
references. This is allocation sharing, not lazy validation or a cache.

The console Machines page also projects live background commands across authorized
chats through the session-list endpoint (`view=running_commands`). It shares the
ordinary subject/host list scope, reads immutable command launch targets, and uses
the existing session command cancellation path; it does not create a separate
process registry or agent tool surface.

`status` survives replay on every item type whose Responses input schema requires
it (hosted calls, apply_patch, computer, local shell, program output); other
annotations are stripped (`packages/codex/src/replay-status.ts`).

### 3.1 Postgres is durable truth; NATS is transport

Postgres commits precede notifications. NATS carries fanout, invalidations,
request/reply and machine streams, never commit evidence.

Connected Machine socket credentials retain their five-minute revocation bound.
Exact runner leases fence routing and event ingestion; enrollment-token renewal
updates future dials in place. The native supervisor owns and closes
each generation's control and bulk socket tasks independently of retained work,
preparing the replacement pair before the broker-reported JWT deadline without
changing the exact runner lease.
See [Connected Machines](connected-machines.md#control-transport-recovery).

API replicas share the `opengeni-agent-state-ingestion` Core NATS queue group
for machine heartbeat/event and Hello persistence. One member handles each
delivery; other machine-event subscribers remain broadcast. Queue delivery is
not durable or globally ordered: exact-runner database fences remain authoritative.
The regular heartbeat renews the connection, marks an unchanged inventory without
profiles as seen and stores the metrics in one transaction. Anything else, or a
failure there, renews by itself first, so optional inventory or telemetry work
never costs a machine its connection.
Attached-browser inventory liveness is stored once per enrollment; unchanged
profiles are neither rewritten nor row-locked. Connected-profile reads derive
their last-seen time from that inventory observation, and disconnects freeze it.
Enrollment serialization and device locks for material changes remain intact
(see `docs/connected-machines.md`).

Established-chat composer submissions (web and native) persist the submitted
model, reasoning and latency as session defaults in the same transaction as
prompt admission (`packages/db/src/session-queue-commands.ts`). Saving a draft
alone changes no session setting. The existing `session.model_settings.updated`
boundary prevents older accepted turns from reverting that choice when they
start; retries replay without reapplying settings. Accepted turns remain frozen,
while later schedules and automatic work inherit the chat's saved defaults.

Session activity uses row-stamped transaction IDs rather than a shared workspace
counter. Incremental discovery uses same-snapshot xmin watermarks for at-least-once
monitoring; list pagination is a live xid keyset, not a retained historical view.
The [activity protocol](session-activity-xid.md) covers rollout compatibility,
decimal token namespaces, relevance ceilings and the later gate-object contract.

`session_event_cursors` transactionally verifies appends/monotonic sequencing/public
`lastSequence`, and carries the session's activity (`activity_at`,
`activity_xid`); `sessions` has no sequence column (migration 2113). Semantic
writers lock sessions for atomic state/events. Exact-attempt raw batches fence attempts,
hold session `FOR KEY SHARE`, serialize cursors, never update sessions. Legacy
SQL rebases at the DB boundary; late raw events roll back/retry semantic admission
before rejected audit persistence.
The cursor trigger advances the sequence and, for semantic events, the activity
in the cursor row it already locks; an event append never writes the wide
`sessions` row. Real lifecycle mutations still update their own fields, and a
session write that moves `updated_at` is copied to the cursor. Session-list
hints for activity come from the cursor's `activity_at`. Activity uses
PostgreSQL statement time without moving an existing timestamp backwards.
Receipt and operation checkpoints explicitly request the same narrow fence
projection as plain event appends; they do not fetch frozen prompts or catalogs
they never read. Plain mutation callbacks retain their full-row contract. Both
projections use identical locks and admission decisions in the same transaction.
Generic event appends (including explicit field updates), history checkpoints,
open-suffix attachment and transport/token markers use that narrow projection
too; none needs frozen session or attempt configuration to perform its write.
Advisory `peekSessionWork` reads also select only their consumed control fields,
without transferring unused prompts or frozen configuration. Query order,
freshness, scope and later claim revalidation remain unchanged; see
[observer measurements](session-work-peek-resources.md).

The worker stream batcher (`apps/worker/src/activities/streaming.ts`) flushes a
requested queue prefix, not every fragment that arrives during an append. Later
deltas retain the existing 100 ms trailing window unless a leading-edge, size or
explicit flush includes them. First text and structural events remain prompt;
structural checkpoints stay atomic with their event, drains stay serialized, and
the existing high-water backpressure and retained failure behavior remain intact.
Drain ownership is published before invoking the append callback, so a reentrant
enqueue cannot start a concurrent append. Explicit flush covers its requested
prefix; the production final flush follows exhaustion of the sequential stream.
Partial deltas can remain in memory until the existing window expires, so crash
cutoffs are not identical to eager draining. Canonical model history is unchanged.
Both write and read coalescers preserve a lone-star reasoning fragment before
another star-prefixed fragment: merging that boundary can otherwise change the
heading separator when an earlier fragment is rendered. This preserves the raw
fragment fold across batch/page partitions; it cannot reconstruct boundaries
already discarded by older stored merges.
The offline worker benchmark accepts `OPENGENI_BENCH_STREAM_CHUNKS` and
`OPENGENI_BENCH_STREAM_DELAY_MS` to exercise paced streams, verifying both stored
delta text and final model history rather than only a completed turn status.

Unread/tree attention use `packages/db/src/session-meaningful-events.ts`'s indexed
non-bookkeeping frontier. Claimed lifecycle/exact parent reads acknowledge only
the frozen human's direct-child content. Finals cover earlier activity, not newer
answers; filtered reads cannot skip unseen content. Manual unread survives replay
until newer consumed activity or explicit mark-read.
[Bounded reads/reconciliation](session-monitoring-mcp.md).

Session list totals materialize narrow, caller-RLS-authorized child metadata once
before recursive traversal. Roots retain their list/scope filters; exact-target
grants do not expand to children. Tree depth does not multiply base session scans.

The workspace live SSE also carries transient session-list invalidation hints.
PostgreSQL commit triggers notify only on list-relevant changes; one lazy dedicated
listener per API process batches dirty IDs at the existing 15-second cadence and
filters them through current list authority before delivery. These hints have no
replay cursor and are never history: reconnect/focus reconciles the authoritative
lists. Web and desktop share the dirty-scope renderer, so unchanged roots, pins,
expanded branches and project windows no longer poll. Missing listener support,
transaction-only database handles, finite HTTP/1 batches and external host ACLs
retain polling. The source is `packages/db/src/session-list-notifications.ts`; the
authorized batch is `apps/api/src/http/session-list-hints.ts`. Each subscriber
keeps one authorization/write in flight and one coalesced dirty set. A timer tick
blocked by I/O flushes when it settles; fast reads keep the normal cadence.
More than 512 dirty IDs becomes the existing
content-free reconcile-all hint; reconnect generations still discard stale reads.

Session-list hints stay out of the writers' transactions (migration 2018). A
transaction that calls `pg_notify` takes a database-wide lock at commit and
holds it until its commit record is flushed, so notifying in every list write
made all such commits in the cluster run one at a time: the first limit on
turns per second for both orchestrators. While a listener drains (an
unexpired row in `session_list_hint_pumps`), `notify_session_list_change()`
queues the hint in the unlogged `session_list_hint_outbox` instead. Every
API process's listener drains it about once a second
(`SESSION_LIST_HINT_PUMP_INTERVAL_MS`) in one autocommit statement that
renews its registration (10 s) and sends each distinct queued hint, unchanged,
on `opengeni_session_lists`, so every listener, including older binaries',
gets the same payloads one commit later; streams still batch them every 15
seconds. A listener drains at once when it connects. A transaction that
queued a hint checks again as it commits, once (the deferred constraint
trigger `session_list_hint_outbox_commit_check`): with no live pump left, it
sends what is queued, its own hints included, itself. A stopping API process
leaves the pumps first, then waits (up to
`SESSION_LIST_HINT_PUMP_RETIRE_FENCE_MS`) until no transaction ID assigned
before it left is still running, then drains. A writer that commits after the
pump left sends its own hints; one whose commit check still saw the pump is
one the pump waits for. So the last pump to leave, for example in a rollback,
leaves nothing committed behind. Without a live pump (older binaries only, no
listener, every API process gone) the trigger notifies in the transaction as
before, and the
first such write sends whatever an expired pump left queued; a crash or
failover that empties the unlogged tables also reconnects every listener,
which reconciles every list. Draft, app-badge and inbox hints still notify in
their own transactions. On PostgreSQL 17, 32 writers committing list-visible
writes went from 658-789 to 1,803-1,843 commits a second (2,152-2,172 for
unlisted writes; `scripts/operator/bench-session-list-hints.ts`).

SSE replays/backfills Postgres and subscribes to fanout. Reads byte-bound prefixes
before transfer; oversized events travel intact/alone. Short pages never prove
EOF. NATS restarts affect delivery/reachability, never history/queued obligations.

Raw-isolation rollback:
`OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED=false` keeps cursor allocation and
validation active while restoring wide-session locking and compatibility writes.

Task-tree [locking invariants](run-lifecycle.md).
Turn finalization joins physical writers and mandatory run-credential pointer
cleanup, but not best-effort deletion of attempt-private secret files outside
the workspace. That deletion uses the original recipient sessions, never route
resolution or workspace capture admission; provider unavailability cannot keep
an otherwise finished turn or its worker alive. See [run lifecycle](run-lifecycle.md).
Connection-use validation follows that lifecycle order with shared read fences
and the existing fair workspace-control queue; independent validations do not
exclusively lock each other, while lifecycle changes still exclude validation.

Deleted session workflows close only after a worker-scoped absence proof;
actor-filtered or wrong-tenant observations stay retryable. The versioned
control peek and deletion-safe terminal activities are described in the
[run lifecycle](run-lifecycle.md).

The macOS Connected Machine LaunchAgent starts in the installing user's home;
explicit session folders remain authoritative. Service rendering is owned by
`agent/crates/opengeni-agent-platform/src/service.rs`.
Heartbeats refresh desktop availability without reconnecting or granting consent;
see `docs/connected-machines.md`.

Connected Machine control replies use a negotiated, process-scoped receipt
journal (`agent/crates/opengeni-agent/src/rpc_replay.rs`). NATS/JWT rotation
rebuilds transport, not execution: immutable delivery identities join accepted
work or replay its reply. Private batches of receiver-issued single-use tokens
are prefetched per authenticated bus and exact process, so warm calls add no
round trip. A fixed per-call elapsed offset preserves exec and receipt deadlines
without charging idle prefetch age. Tokens have a suspend-inclusive monotonic lifetime; neither admission nor requester retry budgets depend
on synchronized wall clocks. Unknown/expired tokens and changed payloads return
prompt non-retryable errors preserving uncertain outcomes. Expired deliveries cannot execute after receipt GC;
unknown outcomes never become never-sent merely because a later retry has no
responder. `packages/runtime/src/sandbox/selfhosted/control-replay.ts` owns negotiation and
bounded recovery. The requester listens for the exact process's hello before
sending and recovers pending journaled deliveries immediately on reconnect,
without resetting deadlines. The native hello follows subscription readiness;
legacy agents keep one-shot mutation semantics. See the
[recovery contract](connected-machines.md#control-transport-recovery).

Transactional file transfers keep the exact connection, operation ID and epoch.
Machine-addressed operations have epoch 0 (not a fabricated session epoch) and
negotiate `transactional_fs_write_machine` in addition to `transactional_fs_write`.
Older transactional agents retain nonzero session-scoped support; the runtime
refuses unsupported large machine-addressed replacements before any file operation.
See [the upload contract](../agent/TRANSACTIONAL-WRITES.md).

Control revisions increase.

Canonical: `packages/events/src/index.ts`, `apps/api/src/http/sse.ts`,
`packages/sdk/src/stream.ts`, [`run-lifecycle.md`](run-lifecycle.md).

### 3.2 Temporal coordinates; streams stay outside workflow history

Settled one-shot and bounded interval schedules retire to `paused` when they
cannot fire again. The existing 24-hour Temporal catch-up window and pending
occurrences remain authoritative; fires it replays after downtime merge into
one catch-up run ([`scheduled-task-access.md`](scheduled-task-access.md),
"Missed and repeated fires"). Retirement atomically enqueues external
schedule reconciliation; its per-schedule lock rereads the latest saved task,
so a concurrent future reschedule is preserved.

Temporal coordinates; activities read Postgres obligations, not signals.
Conversation/goals/queues/usage/provider/tool transcripts never enter workflow history.

Canonical: `apps/worker/src/workflows/session.ts`,
[`run-lifecycle.md`](run-lifecycle.md).

Stalled finalization requests host-owned graceful shutdown: peers checkpoint
before the shutdown ceiling contains stuck writers. Cleanup can consume exact,
independently committed retained-process terminal proof, never manufacture
quiescence or replay unknown commands.
For a failed Connected Machine exec, the launch client may also query its exact
runner for a zero-frame terminal record (failed spawn or cancel-before-start).
That proof releases the turn's local writer custody without waiting for an exit
frame that never existed, changing the original command error, or inventing an
output receipt. Running, lost, mismatched and unavailable observations remain
fenced; the proof says nothing about effects before spawn cleanup.

Unavailable control reads/owned attempts retain bounded, interruptible waits,
not idle/settlement, writer revocation or successor dispatch. Temporal metadata
never proves writer quiescence.
Pool-backed RLS transaction admission retries connection refusal (including
SQLSTATE 53300) up to eight times with jittered exponential backoff, before
entering any callback. Savepoints and entered callbacks are never replayed for
connection loss: uncertain writes use the existing exact-attempt recovery lane.
Settled-owner recovery re-inspects original dispatch and atomically closes
only the exact current owner under control and physical/inference writer fences,
committing quiescence receipt, same-turn recovery and durable wake.

A transaction uses one connection for all its work. Code inside it reads
through its handle, or gets what it needs before the transaction opens; it
never waits for a read on the pool. Enough transactions that each hold one
connection and wait for a second would block each other.

Idle [omits grace](run-lifecycle.md), retaining durable fences.

### 3.3 Logical turns and physical attempts are different

Worker tool checkpoints commit each pending call/result receipt with its
structural timeline event under one exact-attempt fence. The ordered stream
batcher carries the transaction-local mutation; it never delays an individual
result for its siblings. Stable SDK history and proven receipt retirement then
share their own checkpoint, preserving canonical history and recovery ordering.
See [run lifecycle](run-lifecycle.md) for the durability and retry boundaries.

Subscription serving revisions are attempt-scoped; the accepted model and
frozen connection authority remain the logical turn's contract. Shared-core
placement, candidate-aware capacity waits and lease-backed switch events use
the same provider-neutral eligibility rules. A Codex turn fails rather than
parking when the placement snapshot proves only model entitlement refusals.
The worker's serving hooks live
in `apps/worker/src/activities/agent-turn/subscription-serving-capacity.ts`;
the metadata-only catalog helper also serves control-worker recovery without
loading provider credentials. Remote-compaction conversion and UI activation
remain separately gated; see [subscription accounts](subscription-accounts.md).

**Turns** are accepted work; replaceable **attempts** append ordered,
exactly-once atomic history batches.

Creating a session reserves an idle shell; atomic initial admission installs
its first queued turn, events and wake together. Skip-overlap schedules may
admit into an empty stale queued projection only after a locked check of
accepted work and physical writers. The existing explicit operator manifest
can correct never-initialized shells without execution or parent delivery.

`wait_for_input` settles tool-batch execution, preserving trusted authority and
immutable same-turn deadlines. Command results wake only explicit waits; notices
never block inbox input. Ordinary same-human agent messages and lifecycle results use the receiving
chat's last started request context, so different sender account selections do not
split a batch or replace credentials. Restricted/foreign requests and Steer retain
their explicit authority. Each update keeps its own lineage. [Details](run-lifecycle.md).

Agent-created sessions inherit omitted model/reasoning from the calling turn;
latency defaults to `standard`.

Required first-party MCP connect/tools-list outages preserve the accepted turn
through paced durable recovery without a retry-count cutoff. The runtime's
verified setup boundary grants this policy; external servers, tool invocations,
and authorization or protocol errors do not. See [`run-lifecycle.md`](run-lifecycle.md).

`runAgentTurn` is non-retryable and attempt-fenced: retry settlement, never
unknown effects ([fences and recovery](run-lifecycle.md)).
Structured PostgreSQL outages escape executing activities into the existing
exact-attempt DB-only recovery lane, not terminal turn failure or old-attempt
tool replay; physical/inference settlement gates remain independent.
Replay: [notices/catalogs](run-lifecycle.md),
[compaction](context-compaction.md). `packages/runtime/src/prepared-compaction-request.ts`
shares prepared prefixes with both Responses compaction modes and with portable
compaction on Claude and Chat Completions (Gemini through Antigravity included). Both modes retain recent system-role input batches
within existing budgets, preserving chronological accepted goal snapshots.
Each live history and model of a session sends one stored system prompt and
tool text set, its [prompt epoch](prompt-epochs.md) (`session_prompt_epochs`,
applied in `packages/runtime/src/prompt-epoch.ts`); changes in between arrive
as appended history items, and compaction or a model switch starts the next
epoch. Claude Messages epochs also keep the instruction block boundary, so
the shared cache breakpoint survives worker restarts and renderer changes.
At a worker compaction boundary, the SDK finishes through model-step handover
so queued tool events drain before the original compaction signal is raised.
Tool outputs and receipts are published before compaction can retire their history.

Failed-session retry (`packages/db/src/session-retry.ts`) fences failure identity,
reserves actor-scoped receipts, rejects unresolved execution/safety refusals,
and re-enables original turn/history/authority/selected model policy—not
Pause/Resume, prompt admission or synthetic input.

Active-run writes require exact attempt/generation; stale workers cannot write
or settle replacements. Temporal cancellation is intent, not quiescence;
unresolved writers fence capture, rotation and physical settlement.
Exact committed workspace-mutation settlement carries a physical receipt when
mutable authority rejects output. This remains non-replayable; missing or
contradictory admissions, failed commits, caller-owned savepoints, and partial
batches retain the uncertainty fence. See [run-lifecycle.md](run-lifecycle.md).
Legacy Modal exec observations on lease-lost attempts allow same-machine
inference only under exact actor/turn/generation checks; agents inspect before
replay. Finalization stages carry heartbeat/metric evidence
(`agent-turn/finalization-monitor.ts`).

Recoverable shutdown transactionally creates a Postgres workflow wake that
stays unacknowledged until closed-attempt quiescence, so close/exit races cannot
orphan recovery.

Committed session wakes drain independently of recovery discovery, pause timers,
and title migration fanout. The dispatcher heartbeats actual delivery progress
and retries stalled attempts durably; ancillary producers use a separate
maintenance execution. The unchanged ten-second delivery cadence recovers a
producer that exits after commit but before signaling. See [run-lifecycle.md](run-lifecycle.md).

A command stays attempt-owned until durable exact-provider-identity adoption.
The reaper recovers missed adoption for closed legacy Modal commands under its
exact claim. Original identity, output and unknown outcome remain intact;
the durable wake permits later inference without replay or invented exit.
Turn completion/Steer then detach; command cancellation, Pause and terminal
Cancel govern lifetime. Instance stop/revocation/replacement marks Connected
Machine tracking `lost`, never process death; temporary outages preserve it.
Reconciliation batches a fixed due-time frontier, sharing per-instance offline
observations. Historical retirement retains records without input/wakes.
Terminal proof atomically commits settlement/audit. Connected Machine runners
push `OperationCompleted` independently of output attachment and credit; API
ingestion claims the original process/operation, captures retained output through
its verified exit frontier, then uses the same fenced settlement.
`sandbox/completion-locator.ts` combines only
pending exact-process lookups within one event-loop turn using the existing
inventory classifier. Results are discarded after resolution, arrivals during a
read start a fresh batch, and claims still revalidate the command. Missing rows
remain unacknowledged so exits racing adoption retain their heartbeat retry.
Pushes cannot steal an active reaper claim; a racing push preserves an immediate retry. The runner
sends `OperationCompleted` and its operation inventory on the control connection,
never queued behind output frames on the bulk connection, and retries
unacknowledged terminal records on reconnect and with every heartbeat. Completion
collectors use independent ingestion capacity, follow one output attachment to
the exit frame and yield before their claim expires, preserving heartbeat/control liveness.
An exact-operation delivery receipt stops notification retries after durable server
ownership; it never grants output custody. A dedicated first-notification timestamp
bypasses polling backoff once, while failed collection keeps reconciliation backoff.
Reaping remains the unavailable-runner fallback. The event alone does not grant output custody
or acknowledge retained bytes. Unobserved nonterminal
sessions receive fallback input. Terminal reads suppress pending notifications,
not history; running reads suppress neither. Failed/cancelled sessions retain
audit only. Replaceable fanout follows commit. Separate conversation history
uses sequence cursors; `packages/db/src/session-event-slices.ts` transfers bounded
message-scalar slices, never whole histories. Exact tool-name/call-ID filters use
trigger-maintained metadata to avoid detoasting skipped arguments and outputs.
A session's Skill folders are its largest value. They are stored once per
workspace in `session_skill_sets` and named by `sessions.skill_set_digest`, so
children and repeated chats with the same folders share one row (see
[session Skill sets](session-storage-lifecycle.md#session-skill-sets)). The
`sessions` row model omits them: whole-row reads, `.returning()` and
event-write locks never read them. Only readers that return a complete
`Session` select them, through `schema.sessionSkillColumns` and
`sessionSkillsColumn` in the same statement, and responses that never carry
them (the compact chat projection) read with `skills: "omit"`. See
[the measurements](benchmarks/session-skills-row-model.md).
Tool catalog entries, recorded for every attempt and nearly identical across a
workspace's sessions, can likewise live once per workspace in
`workspace_content_blobs`, named by a session content blob row with a NULL
value (see
[workspace content blobs](session-storage-lifecycle.md#workspace-content-blobs)).
Exact tool-name pages merge two disjoint ordered index branches in one statement:
bounded non-null name projections and legacy/oversized-name fallbacks. Each
branch retains its keyset and limit; names keep the database collation and no
input-length restriction is introduced. See [tool-name paging](tool-name-paging.md).
Exact call-ID pages use the same disjoint projected/fallback structure when the
explicit type selection contains only created/output tool events. Other event
types and losslessly encoded IDs retain their original reader. Both ID indexes
are scoped by workspace/session; no call-ID uniqueness across sessions is assumed.
Legacy rows retain their payload fallback (and its read cost); these projections
do not authorize access or replace the retained payload. Full-history Find
(`packages/db/src/session-message-search.ts`) coalesces authorized scalar windows
into bounded snippets/cursors, not histories. See
[`session-message-search.md`](session-message-search.md).

Docker/local SDK processes expose bounded-wait, turn-scoped handles, stay
cancellation-fenced and stop before finalization; agents can test preview
servers without awaiting exit.
The Unix-local/Docker durable supervisor retains terminal run directories for
one day. Cleanup runs independently of command launch with a PID/start-identity
lock, so a slow disk or large history cannot consume the command response deadline;
a later launcher recovers a dead cleanup owner without treating commands as lost.

Interactive ttyd input readiness is separate from command execution proof.
`agent/native/terminal-ready` owns the stock image's Bash 5.2 Readline producer;
`docker/desktop/opengeni-terminal-up.sh` advertises the installed contract via
ttyd preferences without restarting existing daemons. The React terminal hook
binds explicit HELLO/READY metadata to one socket/PTY generation before releasing
bounded early typing. Startup prompts/unsupported shells have a deliberate
queue-discarding manual escape; old images remain labelled legacy. Relay PTYs
retain OPEN_ACK and cursor resumption. See the [readiness contract](../agent/native/terminal-ready/README.md).

Internal filesystem completion is owned by
`packages/runtime/src/sandbox/synchronous-command.ts`: one invocation,
complete separate-stream pages and provider terminal/EOF proof. SDK-native
collection in `sandbox/native-synchronous-collection.ts` begins before Start,
on the original process streams, rather than parsing bounded shell presentation.
Provider adapters own trusted page identities and cursors; routing captures
those pages before acknowledging or settling the original process. Immediate
unretained Modal terminal pages use collector-scoped, session-bound receipts
through that snapshot, cleared when the collector returns or rejects. Physical
exit can settle process custody without proving complete output, but cannot
authorize a successful filesystem result. Channel A and routing
keep this separate from interactive/background shell execution; the worker
reuses its turn cancellation registration for Skill filesystem commands.

Registered Daytona clients bind the same authenticated native sandbox before
filesystem dispatch (`sandbox/providers/daytona-command-binding.ts`). Framed
native sessions preserve exact stream bytes and require original-command exit
plus both stream EOFs; lossy native log projections are not completion proof.
Routing awaits retryable namespace cleanup only after durable output settlement.
Session deletion or absence cannot prove cancellation or output completeness.

`wait_for_input` retains its turn/deadline until input/timeout; acknowledgment
cannot strand eligible input/due waits. `Session.inputWait` drives working/recheck
UI, not unread. `session_wait`/`command_wait` read in-turn; child results carry
final answers. See
[durable-agent-inputs.md](durable-agent-inputs.md).

Canonical: `apps/worker/src/activities/agent-turn/`,
`apps/worker/src/activities/session-state.ts`, and
[`run-lifecycle.md`](run-lifecycle.md).

### 3.4 Long runs are bounded by policy and intent, not arbitrary loop caps

Duration never proves stalled progress. Budget admission, provider capacity,
Pause/Cancel, goals and host policy govern; recovery preserves logical work.
Postgres owns continuations, not Temporal. Goal edits apply unless review
applies; human-owned constraints remain. Goals never live in
`Agent.instructions` or solely workflow memory. Generic caps cannot replace
lifecycle fixes.

Empty finals after goal completion get one handoff, then a typed notice.
See [run lifecycle](run-lifecycle.md).

Non-transient preclaim rejection parks accepted work behind a durable admission
block. Resume/Send/Steer (including queue-row Steer) clears that block atomically
with the accepted direction and wake, without granting authority; receipt replay
never clears a newer rejection. Operational outages retain backoff. Migration
0763 repairs only unchanged, explicitly requested historical queue rechecks.
Paused recovering turns and capacity waiters remain resumable obligations, not
age-based cancellation candidates.

A quiescence receipt proves the previous writer stopped; it does not consume
the recovering logical turn. Wake acknowledgement retains current runnable
recovery debt until claim, and the bounded recovery inventory also rediscovers
quiesced recoveries with lost wakes (0764), using ordinary admission blockers.
Migration 0764 may terminally retire an operator-selected, exact version and
event-sequence-fenced manifest without replay. No manifest means no retirement:
Pause remains resumable, and historical age alone grants no cancellation intent.
Historical child retirement appends a passive, idempotent parent timeline receipt,
not an executable child-result input. It supersedes that child's obsolete pending
nonterminal notices without changing parent control, wakes or model history.
All manifest targets settle before parent receipts advance any event cursors.
Reusable schedules skip under effective Pause instead of reserving an input
that cannot execute; Resume makes later occurrences eligible normally.

Canonical: [`goals.md`](goals.md) and [`run-lifecycle.md`](run-lifecycle.md).

Reports default to chat; large ones use native documents (Documents Skill).
Goal/artifact domains validate requirements/inspection proof.
See [`goals.md`](goals.md).

### 3.5 Each durable store has one job

| Store | Owns | Must not become |
| --- | --- | --- |
| `session_history_items` | Model conversation truth preserving protocol | Audit projections/mutable UI caches |
| `session_pending_tool_calls` | In-flight call/result receipts and resumable open suffix | Conversation history |
| `agent_run_states` | Control snapshots/open-suffix sentinel | Model memory |
| `session_events` | Append-only human/audit timeline, SSE replay | Model input |
| `session_system_updates` | Durable machine inputs: child results/schedules | Synthetic human messages |
| `session_goals` | Standing objective/continuation obligation | Workflow-local state |
| Sandbox leases/envelopes | Provider identity/routing/recovery/workspace-generation truth | Conversation state |
| Knowledge/instructions/Skills/organization identity | Scoped retrieval/governance authorities and lifecycle | Conversation history/temporary task notes |

Terminal turn transitions retire their `agent_run_states` snapshots atomically
at the database boundary, including SQL lifecycle writers. Nonterminal approval,
recovery and capacity waits retain them; later turns use paired canonical history,
not a terminal turn's control snapshots.

One session-work reconciler repairs lost wakes for every session that has work
by one definition (`sessionHasWork`), through bounded identity-only discovery
and scoped, fenced wake registration. It never replays child work; see
[run lifecycle](run-lifecycle.md).

[Archived imports](../packages/core/src/application/archived-session-imports.ts)
use server-only `@opengeni/sdk/session-history-import` for idempotent
`session_events`, never model history/turns/active goals/wakes. Lifecycle seams
establish `asUser` ownership/visibility; upload files first. Imports refuse rolling
deployments. React's projection remains unchanged; `SessionConversation` hides
execution controls. [Product integration](product-integration.md).

[Chat delivery](run-lifecycle.md): lossless content, windowed history.

Knowledge revisions/evidence/receipts live in Postgres; originals in object storage.
Access precedes ranking. Attachments remain conversation resources; agents select
lasting findings/references. Discovery excludes supporting evidence; read-only save
preparation fetches collections and published/pending matches. See [`knowledge.md`](knowledge.md).

Unconditional CORE routes persistent behavior to instructions or Skills, not
Knowledge, preserving destination scope and review; see
[`company-brain-write-routing.md`](company-brain-write-routing.md).

Agent learning governs Knowledge/instructions/Skills: Automatic, Review first,
Off; sparse chat/task overrides and accepted-turn policies freeze.
The worker renders the frozen effective modes and Knowledge destination in the
governance prompt, without attempt IDs or human identifiers. Useful retention is
ordinary work under that policy, including newly created Slack sessions; Slack
source text remains evidence rather than instruction or authorization authority.
Review first stages inactive changes without pausing. Pending reads support reuse/correction,
never authority; ordinary reads are published-only. Instructions/Skills retain
native authority. Instruction edits append to exact baselines or update/remove
unique exact-text anchors; full replacement requires explicit intent. Active-head
CAS and budgets apply. Retired writers remain audit/compatibility evidence. See
[`knowledge.md`](knowledge.md).

The organization identity (company profile) is retired: it never reaches a
prompt, and its agent tools are no longer offered (see
[`company-profile.md`](company-profile.md)). Standing guidance for every
workspace of an organization is the organization instructions: one versioned
text that organization owners and admins set, composed after CORE and before
each workspace's own instructions, and frozen per turn in
`organization_instruction_policy_snapshots` like the workspace instruction
snapshot (see
[`workspace-instruction-policies.md`](workspace-instruction-policies.md#organization-instructions)).

Accepted conversation and tool content stays intact at its canonical boundary;
Opengeni does not rewrite arbitrary credential-like text. Configured secrets
are encrypted at rest and exposed only through explicit permissioned
operations with metadata-only audit.

Generated media and editable artifacts are durable workspace artifacts, not
conversation blobs. Active image history resolves authorized references, including
compaction input. History preserves JSON key order; JSONB serves queries.

Canonical: [`run-lifecycle.md`](run-lifecycle.md),
[`hierarchical-memory.md`](hierarchical-memory.md),
[`scoped-knowledge.md`](scoped-knowledge.md),
[`company-brain-write-routing.md`](company-brain-write-routing.md), and
[`artifact-engine.md`](artifact-engine.md).

### 3.6 Tenancy and authority are established before resource access

Workspace operations require API-resolved authenticated access contexts and grants
before data access. Transaction-local Postgres FORCE RLS adds defense-in-depth;
resource UUIDs grant nothing.

Organization/workspace membership, API keys, delegated grants, private-session
ownership and personal-resource grants remain distinct. Organization keys with
`workspace:admin` may change private-session product settings; DB fences recheck
live keys, including replay. This grants no private-content access.
Only-me chats are on by default for every organization (migration 0611); no
per-organization activation receipt or deployment switch gates them.
Sharing advances viewer-access epoch while preserving accepted execution and
connection selections. Privatization/revocation advance the execution-epoch floor;
privatization requires quiescence and clears staged personal selections.
Neither rewrites receipts. Session creation, UI identity, workers, connection rows
and provenance never imply human authority. Turns freeze initiating principals
and execution/recovery authority snapshots.

An effective first-party permission ceiling of `[]` remains zero delegated
Opengeni authority. Runtime skips only remote Opengeni-delegated MCP preparation,
never pads a grant or signs an empty token; external-host, host-local,
connection-backed and already-authorized native paths keep their own authority.

Managed password sign-ups require email verification outside local development
unless the operator explicitly disables `OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION`.
That opt-out attests new password users before provisioning; it requires an
independent trusted-user boundary. Social-provider proof remains required outside
local development. See [verification configuration](deployment.md#password-sign-up-email-verification).

Organization settings owns the cross-workspace roster and roles. A managed
browser administrator is the ordinary authority. Single-user local deployments
also admit only the access resolver's canonical `opengeni:local/default` + `dev`
browser context to organization metadata, shared-workspace, retention,
company-identity, and organization Codex controls. Provenance, not subject name,
governs; configured, delegated, API-key, service, and agent principals are excluded.
A shared-workspace creator gets an explicit named workspace-admin grant;
organization authority alone grants no operational access. Owners and
organization administrators may open `/workspaces/:workspaceId/settings` in
restricted mode for shared workspaces they cannot otherwise enter. It exposes
identity, direct access, and deletion only, never the workspace provider or
sessions, files, credentials, integrations, or other content. A shared workspace's
Members page is narrower: `members:manage` may add an already-active
same-organization human and change or revoke access only there. Personal or
cross-organization targets, self-demotion, and removing the final administrator
fail closed. The one exception: an organization owner or administrator may
change their own grant there, since their organization role keeps them in
control; the database re-checks that role under the organization fence. The
same authority lists and decides Slack requests to join the workspace.
Candidate inventory shows only active same-organization humans
lacking access, not their other workspace grants.

Managed browser login slots are explicit session-set actors, not tenant hints.
Organization recovery custody is a separate quorum and actor-fenced authority;
ordinary organization administration cannot transfer immutable workspace
ownership or bypass recovery settlement.

Personal connections and resources require the exact human authority that made
them executable. Workspace-owned credentials remain workspace-scoped and are
revalidated at use. An embedding host may narrow access through an explicit
port; it cannot grant access that Opengeni denied.

The managed personal-workspace owner receives a closed permission projection
that includes live viewing and handoff (`stream:view`, `stream:control`,
`stream:acknowledge`, `terminal:attach`, and `files:write`) within their own
workspace, and `capabilities:manage`, so they can configure their own Plugins,
Integrations, and Codex subscription without receiving the `workspace:admin`
wildcard, member management, or API-key delegation.
`requireWorkspaceSettingsGrant` in the access resolver separately admits the
verified managed-cookie owner for Personal workspace preferences, model
configuration, runtime pause/resume, and instruction/Skill autonomy. It checks
the current active Personal pointer and returns the original closed grant;
organization authority or a delegated owner-shaped token cannot use this
exception. Membership, API-key management, and workspace deletion retain their
existing authorization boundaries.

An already-onboarded verified managed human may create additional independent
organizations from the organization switcher. The login and canonical human
identity remain global; each organization gets a separate owner membership and
Personal workspace. The creation lifecycle also creates one first shared
workspace with an explicit administrator grant, refreshes authoritative access
before navigation, and copies no tenant data from the current organization. A
subject-scoped database fence limits this self-service lifecycle to ten
additional organizations per human; invitation memberships do not consume it.
First-sign-in onboarding and invitation precedence remain a separate one-shot
path.

Opengeni Console (`/console`, `apps/api/src/routes/console.ts`) gives
organization owners and admins, and members with a Console role (Viewer or
Editor, `apps/api/src/routes/console-roles.ts`), never API keys or external users, read-only
review of sessions in workspaces the product manages
(`organization_managed_workspaces`): shared sessions and private sessions of
`external_user:` owners, never an Opengeni account's private chat. The review
level (full, metadata, off) and the reviewable-session predicate are applied in
SQL on every read (`packages/db/src/console.ts`), each open is audit-logged
before it is returned, and team workspaces expose cost and counts only. On its
own host (`console.*`, `*.console.*`) the web app keeps every page in Console,
and the API builds auth, invitation and Stripe return links on the request's
allowed host. See [`opengeni-console.md`](opengeni-console.md).

Canonical: `packages/core/src/access/index.ts`,
`packages/core/src/session-authorization.ts`, `packages/db/src/runtime-posture.ts`,
[`organization-tenancy.md`](organization-tenancy.md),
[`organization-recovery.md`](organization-recovery.md),
[`browser-login-session-sets.md`](browser-login-session-sets.md),
[`agent-session-authority.md`](agent-session-authority.md), and
[`credentials.md`](credentials.md).

Complete workspace reads resolve bootstrap metadata first, then read visible
control state and canonical kind in one fresh workspace scope. A hidden or
missing control row still makes the workspace unreadable. The shared tenancy
fence spans both reads; nested calls restore their caller's tenant and actor
settings. This is ordinary READ COMMITTED, not a cached or single-snapshot
workspace view.

### 3.7 Contracts and configuration are code-owned

`@opengeni/contracts` owns cross-boundary schemas, enums, permissions, event shapes,
capability descriptors, and token envelopes; `@opengeni/config` owns settings
parsing, defaults, validation, and derived runtime configuration.

Catalog membership, selectability, and cost have separate authorities. Deployment
membership uses `code` or an operator-owned database singleton; workspace policy,
connection readiness/permissions, organization assignments, and provider health
determine selectability; `/v1/config/client` and session create share one
resolver. Deployment cost policy sets `free`/`credits` independently
of upstream settlement. Workspace Gateway, OpenRouter, Opper, Anthropic API, and
Claude subscription rows are provider-qualified overlays, separate from deployment
catalog/billing. `openrouter/*` and `workspace-openrouter/*` (likewise `opper/*`,
`workspace-opper/*`, `organization-opper/*`) retain distinct provider/billing
identities for identical slugs. Organization OpenAI
(`organization-openai/<model>`) and Azure OpenAI
(`organization-azure-openai/<deployment>`) are the organization peers of the
workspace direct routes: one encrypted key (plus Azure's non-secret endpoint)
per organization, inherited by shared workspaces only (see
[model-providers.md](model-providers.md#organization-openai-and-azure-openai)). Claude setup:
`apps/api/src/routes/workspace-model-providers.ts`; transport:
`packages/runtime/src/anthropic-messages.ts`.
The optional `antigravity/*` overlay intersects a deployment's Gemini list with
the signed-in person's verified models. Its subscription never joins a shared
pool. The worker owns the tool loop; the adapter translates each request and
response without editing stored history or falling back to an API key.
Claude request-byte and independent image bounds live in
`packages/runtime/src/anthropic-request-size.ts`; exact checkpoint-prefix fitting
is in `packages/runtime/src/anthropic-compaction.ts`. The worker claims a fenced,
durable one-per-turn byte-recovery allowance before summarizing a prefix and
preserving its complete suffix. See [context compaction](context-compaction.md).
Workspace `modelCompactionThresholds` preferences resolve through
`workspaceModelCompactionPolicy` in config at model preparation. The API catalog
and Models → Context & compaction page expose the same default/override/effective
values without changing immutable model definitions or frozen compaction modes.
Per-model PATCH/reset is atomic in the workspace settings store; request-byte
guards remain independent of the token preference.
The shared `claudeNativeModelProfile` in `packages/config/src/models/claude-models.ts` owns
native model effort vocabularies, defaults, context windows and output ceilings;
both catalog projection and request shaping consume it.
Accepted turns freeze provider identity, not cost; drain/fence before changing
`free`/`credits`. Database `codexModels` changes membership, not credentials;
retirement preserves exact accepted execution.
Accepted execution-policy digests tolerate only provably additive latency-mode
and input-modality declarations, retaining the frozen mode and request tier;
provider identity and all other executable fields remain exact.
`packages/core/src/codex-model-availability.ts` requires exact live support on every
permitted serving account for browser/default/agent choices. It rechecks authority
and reuses the shared core's stored catalog only while its credential generation
and original expiry remain current; stale observations use the existing scoped
token/probe path. Successful durable composer saves can prepare those facts via
`packages/core/src/application/draft-model-preparation.ts`. Typing never admits a
turn, starts a workflow, acquires a turn lease, calls a model, or wakes compute.
Its credential read is fresh-only: renewal and connection-health changes are
left to normal access, so preparing a draft cannot revoke its own readiness.
The worker can start the same fresh-only hint after atomic claim of a valid
frozen Codex turn, alongside settings and policy preparation. Cross-provider
failover and compaction retain the ordinary path. The activity owns and drains
the hint; account placement still runs its original live entitlement check,
which alone may renew credentials and consumes only generation-matched,
unexpired stored facts. No model-input projection moves with this hint.
See [typing preparation](design/typing-turn-preparation.md).

Claude projects system inputs at native phase boundaries, adding a labeled
machine-continuation anchor when needed, without changing canonical roles/content.
`anthropic-request-error.ts` provides bounded durable diagnostics; transport
exception text stays structural.

Model admission overlaps pooled metadata, preserving authority;
transaction handles stay serial. Public connection and custom-model metadata
share a short scope through `packages/db/src/workspace-model-catalog-inputs.ts`;
default selection and fresh admission still read independently, outside provider
discovery and credential I/O. The HTTP model-catalog route reuses that public
metadata scope on pooled connections, retaining its own provider lists and fresh
subscription readiness; see [HTTP catalog resources](http-model-catalog-resources.md).
Enums remain additive within major releases;
parity tests pin mirrors.

Canonical: `packages/contracts/src/models/`, `packages/config/src/models/`,
`packages/core/src/model-catalog.ts`, `packages/core/src/default-session-model.ts`,
[`model-providers.md`](model-providers.md),
[`model-connection-access.md`](model-connection-access.md),
and `packages/sdk/test/contract-parity.test.ts`.

Residency: every route carries `ConfiguredModel.residency`; EU status comes
only from that record (`isEuResidency`), and unknown is never EU. Canonical:
`packages/contracts/src/model-residency.ts` and
[`eu-only-inference.md`](eu-only-inference.md).

Model display: outside Models settings a model is its clean name plus its maker's
logo, never a routing prefix, connection id or organization/workspace scope.
`packages/contracts/src/model-display.ts` (`modelDisplayName`, `modelVendor`, re-exported
by `@opengeni/sdk/model-display`) and `@opengeni/react`'s `ModelName`/`ModelMark` are
the one source; the console's `packages/react/src/app/components/model-identity.tsx` adds the
logo tile and payer hint. The picker merges org- and workspace-connected copies.

Agent configuration: `packages/contracts/src/agent-config/`; null configs stay legacy
([design](design/agent-configuration.md)).

### 3.8 A Connected Machine is first-class primary compute

Connected Machines (`selfhosted`) run agents without sandboxes. [Updates](../agent/README.md#distribution)
fence admission, require idle commands/uploads and owned browser/computer controllers,
and defer without proof. `opengeni-agent-engine::update_drain` owns one process-wide
reservation boundary. Platform scopes pass existing guards to blocking actions,
PTY child cleanup, job descendants and relay pumps; generation tasks own only
waiters. Reply bytes and their receipt enter the transport as one command;
blocked writes retain the receipt, and losing that connection fails it before
reconnect. Replies settle on their original transport; expired or failed delivery
does not itself mean native work remains. Each physical producer retains its own
reservation until completion. Failed setup, cancellation and panic transfer owned
process handles to cleanup; its handover exemption is revoked. Cleanup faults are
producer-scoped and redeemable only by positive completion, never by a global
reset or a dropped guard. The attached-browser bridge reserves
before spawn and retains timed-out commands until matching physical results.
The private controller update transaction fences new HTTP requests, including
queued JSON, before the host atomically seals final admission. Operation-result
retention and consumer-generation acknowledgments remain engine-owned.
Attempt-owned `run_on` commands use the same bounded observation and durable
session-command adoption as attached exec. A running receipt transfers custody
before the API returns; HTTP disconnection never requests a process stop.
After a Connected Machine command's foreground consumer ends without terminal
proof, turn cleanup retries durable stop-request adoption using the original
enrollment, connection and operation. Cancellation and observation cannot block
that independent handoff. Only committed ledger custody or terminal proof
releases the writer; a failed handoff keeps it joined. Cleanup never replays the
command, changes its route, or acknowledges retained output.
They gain no duration limit. Unix streamed commands remain eligible
for update handover; browser-controller holds have their own progress reason.
The same admission proof produces bounded category/count update-blocker
snapshots. Private controller/session identities never cross into enrollment-wide
diagnostics. Exact-operation/process-fenced progress persists the snapshot on the
enrollment, clears it on advancement or process replacement, and projects its
age and elapsed hold into Machines/fleet. This is evidence, not cancellation or
permission to relax admission; older generic busy receipts remain unspecified.
Mac updates preserve signed bundles and
[ACLs](../agent/TRANSACTIONAL-WRITES.md).

Machines own files, Git auth, environment and [credential renewal](connected-machines.md).
Opengeni neither clones repos nor installs durable credentials;
child Codemode authority is transient/attempt-bound.
[Recovery](run-lifecycle.md) restores capabilities without tool replay.

Foreground output releases once its exact tool-result receipt, output event and
journal are durable, independently of turn completion. Other owners retain output.
Background output-release probes and claims park disconnected runners without
changing custody. Reconnect restores eligibility; proven retirement remains due
for final settlement.
[Streaming exec](connected-machines.md#streaming-exec-op-stream).

Machine paths are session-specific. Offline operations fail typed; reasoning continues.
Availability never authorizes provisioning, snapshotting or terminating a user's computer.

Structured Files binds paths, route, capability epoch and root per request; changes
conflict. OS permissions govern machine reads; managed access remains workspace-confined.

Creates preflight liveness/root then atomically bind verified machine authority.
Generated schedules freeze/revalidate scoped targets without managed fallback.
Unbound `selfhosted` creates leave no queued shell.

Omitted child placement inherits parent machine/root and shared home/group,
including attached `backend:none`; selfhosted-only children require a machine.
Personal machine tree consent uses protected exact-attempt creation witnesses,
immutable parent/turn links, same-owner causal
humans and the original revocable grant at claim and dispatch (0851); it neither
copies grants nor expands other personal resources. Every ancestor machine
snapshot must remain current. See [Connected Machines](connected-machines.md).

Machine homes never pre-provision boxes. Explicit `session`/`default` clears the
machine pointer and verifies managed compute via viewer/lease authority;
`none`/`selfhosted` offers none.

Connected Machine event ingestion drains NATS immediately into exact-process
queues, not one global database queue. Connection subjects progress concurrently
within a fixed database-concurrency bound and preserve order; only consecutive
pending heartbeats collapse latest-wins. GoingOffline/update-progress events
remain ordering barriers. Database slowdown delays telemetry, but stale
killed-runner heartbeats cannot repeatedly renew its short ownership lease.
Canonical:
`apps/api/src/sandbox/metrics-ingestion.ts`.

Transport authentication refusal suspends only its exact saved machine connection.
`agent/crates/opengeni-agent/src/credential_renewal.rs` owns recovery through the
existing signed enrollment renewal protocol; only an explicit permanent denial
persists reconnect-required state. File reconciliation resumes renewed credentials
without replacing host work. Machine diagnostics never attribute unsigned bearer
claims or expose another workspace's saved connections.

Canonical: `packages/runtime/src/sandbox/selfhosted/`,
`apps/worker/src/activities/agent-turn/sandbox-establish.ts`,
`packages/core/src/domain/scheduled-tasks/`,
`apps/worker/src/activities/scheduled-tasks/`,
`agent/proto/opengeni_agent.proto`, [`connected-machines.md`](connected-machines.md),
and [`rules/connected-machines.md`](rules/connected-machines.md).

### 3.9 Compute routing and sandbox ownership stay explicit

A new session may name only a sandbox backend the deployment serves
(`sandboxBackendServed` in `packages/config`): its default, `none`,
`selfhosted` with Connected Machines on, and providers whose credentials are
configured; `local` and `docker` run on the host and are served only as the
default. Every create path applies it (REST/SDK, `session_create`, forks,
schedule save and run admission) because the worker builds whatever provider
a session row names. Shared children and existing rows keep their backend,
except that a host backend the deployment does not serve is refused again
before any box, hook or credential. Session code rebinds settings to the
session's backend (`{...settings, sandboxBackend}`), so the rule reads
`Settings.deploymentSandboxBackend`, which `getSettings` fixes once and every
spread keeps (`hostSandboxBackendRefused`). The worker fails such a turn at
start with the terminal `sandbox_backend_not_served`; `resolveSessionSandboxRuntime`
answers every API-direct surface (Channel A terminal, files, browser and
computer, and viewers) with 409; and `createSandboxClientForBackend` refuses
the `local` or `docker` client for any other caller, whatever the host image
contains. A stored host-backend lease that is still draining on such a
deployment stays draining (fail closed) rather than being stopped through a
refused client.

A human owner's personal-machine move during a turn is explicit consent for
that logical turn, independent of the initiating person. The separate turn
receipt and attempt bindings survive recovery without rewriting accepted
snapshots or borrowing the owner's other authorities. Exact-attempt route
projection exposes only the consented machine; ordinary discovery stays
owner-only. Live owner/membership, enrollment/authority generations, session
execution epoch, interruption and route checks precede dispatch. See
[Connected Machines](connected-machines.md).

The human Machines response may explain the personal machine attached to a
chat: its name, owner's display name, and whether the next queued human turn
has a different initiator. `get_session_machine_access` first resolves the chat
under the viewer's ordinary RLS, then uses a narrow compute-read capability;
it neither adds the machine to discovery nor authorizes attachment or execution.
The console warns before Send and offers the existing authorized machine picker.
Known owner mismatches disable futile rechecks until the pointer or access changes;
changing machines never clears an explicit pause. Claim diagnostics classify the
reviewed owner rejection without logging SQL, parameters or raw exception text.

A queued message whose causal person is not the personal machine's owner is
not runnable work there: claim, peek, idle, goal, wake and steer delivery skip
it (`packages/db/src/machine-owner-wait.ts`), so it can neither block nor
interrupt the owner's turns. The owner's next claimed turn writes it once into
history ahead of its own prompt and supersedes it; a machine move wakes the chat
so it can run elsewhere. Agent steers for anyone but the owner are refused up
front. See [Connected Machines](connected-machines.md).

Modal recovery: singleton human consent (`packages/core/src/application/sandbox-recovery.ts`)
or proved provider loss (`packages/db/src/sandbox/`): the quiescent group restores a
verified checkpoint, else continues empty, warning every member; never replays.
See migrations 0495/0526/0548, [run lifecycle](run-lifecycle.md).
Operator reauthorization supersedes verified public recovery;
[provenance and gaps persist](run-lifecycle.md#explicit-same-session-historical-checkpoint-consent).
Current portable archives are revalidated on a new attempt even after a prior
non-retryable restore verdict; cold replacement election adopts the accepted
backend without rewriting archive provenance. Human recovery uses the same
session recovery endpoint for exact-archive retry or deliberate empty-workspace
continuation. Empty continuation preserves group identity, requires control of
every quiescent member (or operator authority), retains archives and records a
permanent notice/warning for every member. The supported operator entry point is
`scripts/operator/sandbox-recovery.ts`; see
[current workspace recovery](run-lifecycle.md#current-workspace-retry-and-deliberate-empty-continuation).
For [an independent concurrent tar](run-lifecycle.md#operator-recovery-from-an-independent-portable-copy),
an operator may bind an audited one-use hydration source to a specific lost
Modal lineage. Only the selected session's normal worker can restore it to a
new box. The copy never becomes a managed checkpoint; verified publication
starts a new unsaved generation without replacing either archive slot.

Opengeni compute (`compute`) is a managed sandbox whose provider session is the
machine agent: leases, groups, setup and usage follow the managed path, while
transport (op-stream, relay PTY/desktop, agent error grammar) follows the
Connected Machine path via `usesAgentTransport`. Its agent is reached through
the API's agent gateway over its host's link, never by dialing Opengeni.
Link renewal locks the enrollment before sampling the database clock, checking
the owner/instance and extending its lease in one statement; a longer heartbeat
lease is preserved. Refusal codes and renewal cadence are unchanged.
Compute sleeps idle sandboxes, so compute leases never idle-drain; group end
(chat/workspace deletion, or every chat of the group archived) drains them and the reaper deletes the sandbox and
revokes its `sandbox` enrollment. See [compute backend](compute-backend.md).

The elected compute-control leader owns [elastic sandbox hosts](compute-host-scaling.md).
`compute-fleet/src/scale.rs` decides capacity; `compute-control/src/leader.rs`
coordinates placement demand, draining and fencing through `group::HostGroup`.
Only the separate VM fleet can reach zero, never the control service or its store.

Home-compute selection proves establishment authority; invalid pointers reconcile
visibly. Leases/reapers—not viewers—own sandboxes. Identity precedes setup; capture
fences writers. Exact-instance loss never authorizes ambiguous replay. Routing stays
lazy; raw handles serve setup/capture (`turn-sandbox-access.ts`).
Docker drains attach only to capture the authenticated owned host workspace;
they never call ordinary SDK resume or create a replacement execution wrapper.
The protected SDK ownership receipt and current lease/capture fence precede
descriptor-bound content reads. Missing legacy custody or failed capture retains
data and unresolved lease truth; post-publication exact-container teardown
then releases the fenced host workspace directory, because the cold commit is
archive-only and nothing references it afterwards. Canonical leaf:
packages/runtime/src/sandbox/providers/docker-workspace-drain.ts.

Pending cancellation accepts non-dispatch only from call-scoped routing admission
proof or typed provider rejection. Credential command decorators preserve these
invocation options up to routing, which never forwards proof callbacks to the
provider. Issued helpers retain independent physical joins after original retained
registration. See [run lifecycle](run-lifecycle.md).
Global Modal inventory uses an owner-only SELECT capability under FORCE RLS (0497).

`lock_live_native_original_origin_v2` (0632) is an inert,
trusted-server-only LIVE-origin projection, not a host authenticator or custody
grant. Only its tests call it. Its transaction joins the exact accepted attempt, immutable initiating human,
current membership/Personal pointer, control, route and execution-authority
floor before any lease acquisition. Function-lifetime owner-only read
capabilities preserve private-session isolation without changing the caller's
subject. Host request authentication and cold reservation remain separate;
there is no provider call, closed-origin maintenance authority, budget reset or
native producer activation in this seam.

Stock Modal non-PTY/no-`runAs` commands support native subreaper supervision.
Exact-instance capability verification precedes admission; durable invocation
retention precedes dispatch. The supervisor starts idle. Only original launch
releases user code; reconstructed observers never release abandoned reservations.
Invocation-authenticated quiescence
receipts are persisted before ACK permits supervisor exit. Canonical database
settlement additionally requires authenticated provider terminal evidence and
atomic output capture, on natural completion as well as cancellation. Deadline
cancellation intent is monotonic across reconciliation claims and fences new
stdin; already admitted writes remain blockers until settled. Provider loss,
missing proof, and descriptor-free legacy commands never become successful
supervision. See [command supervision](command-supervision.md).

Modal `TaskExecStart` recovery requires read-only task/router lookup or local
channel-readiness failure before any Start RPC, for native and pinned-SDK
setup/filesystem/archive commands alike. Typed proof permits finite
five-replacement same-turn recovery. Exhaustion parks proven non-dispatch as
`sandboxSetupRecoveryExhausted`, retaining count five; peek and claim refuse
automatic replay. Server DNS text and post-dispatch errors
never prove non-execution. Uncertain Starts return typed outcome-unknown
results, never transport retries, and block replay. An unwound setup parks its
turn as recovering with `sandboxSetupOutcomeUnknown`; peek and claim refuse
redispatch until control reconciliation verifies every invocation of that exact
closed attempt physically settled, including a positively exited home setup
invocation. It then clears only uncertainty and wakes the original turn to
rerun idempotent preparation. Pause, exhaustion and history are preserved;
loss and deadlines remain insufficient proof. Published
consumers use unpatched Modal: the runtime owns its error class and recognizes
SDK boundaries by a local own-Symbol marker, never patch-only imports, names,
codes or text.

Snapshots use `OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS`; zero-holder drains/rotations
may override with `OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS`. Boot reserves the
larger budget plus reaper period, even for historical Modal leases after backend
changes. Drain budgets cover dispatch/capture/retry within the lifecycle ceiling.
That budget bounds a drain attempt's wait, not its capture: a slower capture still
publishes late, and a worker never runs two drain captures of one lease epoch at
once (see `docs/run-lifecycle.md`).
The provider's own hard snapshot timeout for a drain is the separate
`OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS` (default 10 minutes, and at
least twice the drain wait), so a snapshot slower than the wait can finish instead
of being cut off by Modal at the wait. After a settled failure, the next full drain
snapshot of the same lease epoch waits 30 s, doubling up to 10 minutes; a backoff
never runs past the start of the mandatory pre-deadline save window, and there is
none inside it. The count lives on the lease (`drain_capture_failures`, migration
1253): failures of the current drain since the box's last successful save,
reset by a published save, a re-arm to warm, or a new epoch.
When Modal native drain snapshots of one lease epoch have failed three times over
at least 15 minutes, or once inside the pre-deadline save window, the next drain
saves a portable tar that leaves rebuildable folders out instead
(`REBUILDABLE_WORKSPACE_DIRECTORY_NAMES` in
`packages/runtime/src/sandbox/workspace-archive.ts`: dependency installs and
tool caches such as `node_modules`, `.next`, `.venv` and `__pycache__`, plus
`target` next to a `Cargo.toml`; never `.git`, `dist` or `build`). One bounded
`find` lists them and sizes what is kept, capped at 256 MiB with object storage
and 16 MiB inline; a walk with more than 2048 such folders, a name it cannot
report safely (a newline), or an incomplete list means no reduced save. The tar
and its fingerprint leave out exactly the same anchored, glob-escaped `./path`
patterns, and the tar is bounded by the drain's provider timeout. The
descriptor records `omittedPaths`; the timeline says which folders were left
out, and the next turns' model input carries a workspace note until a full save
replaces it. The drain stops the box deliberately (`captureAbandoned`) when a
reduced save fails or cannot be stored inside the save window or after an hour
of failures, when one is still running at the end of the wait inside the save
window, or when no reduced save can be tried inside the save window. Outside the
window a slow reduced save is left to finish under its own bound, and a box with
nothing to leave out keeps retrying full snapshots. The cold commit that
records the loss also appends its
`sandbox.box.terminated` event (taking the group's session rows before the
lease, in the canonical lock order), naming the last save's time
(`unsavedSince`) for the timeline notice; the loss record keeps `unsavedSince`, so a later
restore of exactly that save adds no second notice while a restore of any other
save is announced. The model's restore discontinuity is unchanged.
Only Modal qualifies; other backends keep their existing retry path.
Warm-capture reclamation/heartbeat cleanup retain holders through the original
deadline after turn closure: no takeover or authority extension.

Supervision-key presence (even malformed) blocks legacy containment enrollment,
drain capture, publication and teardown. Only a warm point-in-time checkpoint
that runs around the command, published one generation behind, may capture
the box meanwhile (migration 0685). Observation failure never proves exit.

Acquisition/mutation waits extend once through the first durable capture deadline
plus handoff grace (one-hour cap). Expired/replacement claims never replenish
budgets; zero-wait probes remain immediate. Expiry grants no capture/writer authority.
Policy: `packages/db/src/sandbox-transition-wait.ts`.

Settled capture rejection releases only its exact unpublished claim so waiters
can re-arm the intact instance. Unresolved timeouts and publication/teardown
failures retain ownership. Fresh claims get fresh provider request IDs;
uninterrupted replacements retain stored IDs for late-result adoption, never
reuse pre-mutation snapshots after release.

Rotation recovery: [lifecycle](run-lifecycle.md).

Archive capture/restore: [storage](workspace-archive-storage.md).

Lease liveness, provider existence, route attachment, archives, workspace readiness,
and operation availability are independent; a warm row does not prove executability.
An attached sibling whose bounded warming wait expires yields to same-turn
lifecycle recovery rather than failing the turn or replacing the elected creator.
Only that creator renews the warming lease; the reaper still fences abandoned owners.

Resolve synthetic groups' effective backend once from session policy and deployment
configuration. Fleet, swaps, viewers, API operations and worker turns share that answer.

The contracts enum and provider registry own backend membership and ordering.

Canonical: `packages/contracts/src/sandbox/backends.ts`,
`packages/runtime/src/sandbox/providers/index.ts`,
`packages/runtime/src/sandbox/routing/`,
`apps/worker/src/activities/sandbox-lease.ts`, and
[`connected-machines.md`](connected-machines.md).

Modal creation: `sandbox/providers/modal-create-session.ts` and `modal-create-boundary.ts`
persist an operation before dispatch and attribute its receipt before setup.
Unknown outcomes fence replacement; historical discovery requires exact provider
identity. Ordinary draining owns termination. See [lifecycle](run-lifecycle.md).

### 3.10 Client/server compatibility policy

Canonical policy: [`design/api-compatibility-policy.md`](design/api-compatibility-policy.md).
Existing integrations keep working across every production update. The
public surface (SDK-reachable `/v1` routes and their shapes, including every
route a published SDK calls, the session event envelope and types,
`@opengeni/sdk`/`@opengeni/react` exports, public ingress routes, and their
documented behaviour) only evolves additively, and both sides are tolerant
readers. A major release or deprecation period never permits a break; an
incompatible design ships as a new version beside the old one, with
version-specific adapters over shared application logic. `bun run
check:public-api` and the major-changeset guard enforce it in CI.
The [published SDK integration lane](api-compatibility-testing.md) runs current
source and pinned npm builds against the current API and worker. The static
guard also prevents silently removing tested versions from this bounded matrix;
the matrix is not a limit on the compatibility promise.

Official builds expose `serverVersion` in health and client config; nothing
negotiates at runtime. `x-opengeni-sdk-version` is optional, content-free
request/trace metadata, never an admission gate or metric label.

`x-opengeni-api-contract` fences only cookie-authenticated browser mutations
([details](product-integration.md#api-contract-revision)).

An optional field that changes execution authority is not ordinary additive
data: readers ship first, external writes stay behind a default-off admission
switch until every shared-queue consumer is compatible, and public projections
stay safe for old open browser bundles. Admitted fields execute regardless of
the local switch; activation switches gate producers, not consumers.

Canonical: `packages/sdk/src/`, `packages/react/src/`,
`packages/contracts/src/`, `packages/sdk/test/contract-parity.test.ts`,
and `scripts/public-api/`. A client method lives in the class of its API area
(`packages/sdk/src/client/<area>.ts`, over the shared `client/transport.ts`), its
wire types in `packages/sdk/src/types/<area>.ts`.

`embedding-client.ts` adds administration; `/browser` and `/artifacts` stay
narrow. `/session-proxy` adds grants, transactional source authorization, session-bound
tickets, bounded streaming, and `toolServer` tokens for `/tool-auth`
([embedding](embedding.md)).
Its optional [text choices](embedding.md#public-text-choices) contract uses
`text-choice-routes.ts` for route admission, `text-choices.ts` for server-owned
policy and responses, and `text-choice-event.ts` for both history and streams.
`text-choice-tools.ts` projects optional host effects after a server-only
event read (`packages/db/src/session-tool-event-bindings.ts`) matches the
accepted connection and the exact attempt's catalog, including resumed approvals.
Only `text-choice-fetch.ts` adapts this wire format for the existing composer,
including stable public IDs for level and speed combinations. Optional companion
projections live behind the server-only `@opengeni/sdk/text-choice-features`
entry so the browser does not load the contracts runtime. `text-choice-apps.ts`
projects pinned display documents and app data; `text-choice-app-tools.ts` binds
gateway invocations to allowed definitions and host-selected public results.

### 3.11 Work discovery remains advisory and permission-first

Compact related-work discovery is read-only, projecting already-authorized sessions,
durable semantic titles, active goals, and bounded typed work claims.
Workspace/private-session rules, exact live-attempt validation, Slack-private
scope, and optional embedding-host list narrowing precede lifecycle filters,
matching, ranking, counts, cursors, or ancestor labels. Hidden sessions cannot
influence even aggregate output.

Work claims are non-exclusive evidence, not repository reservations, ownership
transfers, access grants or control triggers. Mutations require exact-attempt CAS/operation-id
fences; terminal goal/session lifecycle settles active evidence, retaining immutable
revisions. Search excludes opening prompts, instructions, resources, tools, files,
and full history; agents need not search before working.

Canonical: `packages/contracts/src/work-claims.ts`,
`packages/db/src/work-claims.ts`, `packages/db/src/sessions/discovery.ts`, and
[`work-discovery.md`](work-discovery.md).

### 3.12 Usage allowances constrain debits, not authority

Org admins set budgets; workspace admins split members. Counters permit
overshoot, not reservations; shares may oversubscribe.
`OPENGENI_USAGE_ALLOWANCES_ENABLED=false` (default `true`) opts out of new policies.
Canonical: [`usage-allowances.md`](usage-allowances.md).

Read-only authorization and counter projections do not mint write capabilities:
see [`read-only database paths`](design/read-only-database-paths.md). Private
counter SELECT policies remain owner-only and tenant/schema bounded; mutation
capabilities and live authorization checks are unchanged. API-key last use is
coalesced telemetry, never an authorization cache.

### 3.13 Task usage limits stop admission, not running work

One optional USD-micro limit per root session counts the pre-margin
API-equivalent model cost of the whole tree, settled synchronously into a
per-root counter. Admission refuses new model requests; no reservations, so
admitted calls may overshoot. Default-off `OPENGENI_SESSION_USAGE_LIMITS_ENABLED`
gates producers only. Canonical: [`session-usage-limits.md`](session-usage-limits.md).

---

## 4. System architecture

Opengeni separates durable control, live transport, and user-code execution.

```mermaid
flowchart LR
  Client["Web / SDK / host / browser extension"]
  API["API\nHTTP, auth, domain adapters, SSE"]
  Core["Core\naccess, domain, billing"]
  PG[("Postgres\ndurable truth")]
  Temporal["Temporal\nsession orchestration"]
  Worker["Worker\ncontrol activities + agent turns"]
  Runtime["Runtime\nmodel, tools, sandbox routing"]
  Sandbox["Provisioned sandbox"]
  Machine["Connected Machine"]
  NATS(["NATS\nlive fanout + machine transport"])
  Relay(["Relay\nConnected Machine pixels + terminal"])
  Realtime(["Realtime provider\nCodex + Azure Live WebRTC / Gateway WebSocket"])
  Objects[("Object storage\nfiles and retained bytes")]

  Client --> API
  API --> Core
  Core --> PG
  API --> Temporal
  Temporal --> Worker
  Worker --> Runtime
  Runtime --> Sandbox
  Runtime --> NATS
  NATS --> Machine
  API -. live events .-> NATS
  Worker -. live events .-> NATS
  PG --> API
  API --> Client
  API --> Objects
  Worker --> Objects
  API -. grants / negotiates .-> Realtime
  Client <--> Realtime
  Client <-. signed object transfer .-> Objects
  Client <-. authorized sandbox stream .-> Sandbox
  Client <--> Relay
  Relay <--> Machine
```

Materializer/outbox sidecars use `packages/config` storage/broker settings,
telemetry and dedicated DB posture, never API/sandbox credentials. Adapters:
`apps/worker/src/editable-artifact-materializer-service.ts`
and `apps/worker/src/editable-artifact-outbox-service.ts`.

Their deployed images contain self-contained Bun bundles, not the source tree
or development dependencies. The materializer additionally carries the exact
read-only native runtime and its isolated executable; the final slim image
verifies the executable's runtime identity and native ABI before publication.

API/worker deployment images use `scripts/assemble-server-runtime.ts` and
`scripts/copy-runtime-dependencies.ts` to retain only bundled entrypoints/assets
and their frozen external dependency closures. Migration and catalog Jobs keep
their command paths and reviewed data in the API image. Temporal's prebuilt
workflow path does not eagerly load its source compiler; explicit compilation
keeps the existing compiler behavior. Documents upload parsing already runs on
the control worker via Temporal: only the worker image carries LiteParse's native
closure, LibreOffice and English OCR data. The worker starts one short-lived process
per file, which takes its memory from the budget shared with the speaker models and
PDF export, so parallel files wait instead of exceeding the container's limit.
A file that waits too long goes back in line and holds no worker meanwhile.
API-local voice normalization/segmentation
retains FFmpeg,
with no additional hop or cold start; native artifact rendering retains fonts.
Worker-side video validation needs FFprobe from the FFmpeg package. Desktop
recording executes inside the desktop sandbox, not the worker host. Native
artifact import/export uses the artifact runtime, not LibreOffice. The API runs
each Office import in a short-lived process of its own
(`apps/api/src/editable-artifact-office-import-runner.ts`), one at a time and
within a time and memory limit, so a large file does not block other requests; add
API replicas to import more files at once. Embedded API
compositions can still use inline indexing and must supply its host dependencies.

Contract schema initializers use pure `defineSchema` factory boundaries so
release bundlers can omit unused validators, including nested constructors.
Used validators remain eager and retain their public schemas and parse behavior;
the helper does not defer work to the first request. Only side-effect-free schema
construction belongs inside these annotated factories.

Organization action descriptions use the named request-schema registry in
`apps/api/src/mcp/action-schema-imports.gen.ts`, generated with the action catalog.
Namespace-wide contract discovery is build-time only; runtime projection keeps
the original schema objects and exact JSON output without retaining unrelated
contract exports.

Object storage loads only the configured provider's SDK. The synchronous
`createObjectStorage` factory loads its SDK before returning; worker startup
calls `prepareObjectStorageProvider` before registering its default activities,
so the first activity does not pay import cost. This preparation constructs no
client, opens no connection and changes no pool or cache policy. The published
ESM package supplies Node's `createRequire`; Bun release bundles retain literal
provider require boundaries without requiring a full runtime dependency tree.

### 4.1 Request and event path

1. `apps/api` establishes perimeter, trace, authentication, workspace/grant.
   iOS app inference admission checks the signed-in person's current
   [AI processing consent](product-integration.md#native-app-ai-processing-consent).
2. Routes call `@opengeni/core`; validated state/events/queue/control/audit/wake
   intent commit in Postgres.
3. Child spans time creation; fanout/wake start post-commit, detached from
   the response; the wake outbox repairs a lost wake. Notifications never prove admission:
   queued turns/pending Agent Steer cannot acknowledge durable wakes without
   attempt-fenced Postgres claims.
4. Workflows dispatch durable obligations. Workers claim turns/register attempts
   and freeze execution/authority before runtime.
5. Post-claim session/capability reads overlap with unchanged scopes before
   credential/policy gates. Runtime builds model/tools and lazily establishes
   sandboxes or Connected Machines for compute.
6. Events commit before best-effort fanout; SSE replays/backfills Postgres.

Orchestration failure receipts retain bounded, content-free diagnostics regardless
of protected export; correlation binds signed caller attempts, never tool targets.
Source:
`apps/api/src/mcp/orchestration-failure-diagnostic.ts`; contract:
[`mcp-surfaces.md`](mcp-surfaces.md#tool-argument-errors).

### 4.2 Control path versus data path

API/Postgres/Temporal/workers own control. NATS projects it/transports authorized,
owned Connected Machine commands. Browser data uses short-lived API grants,
never independent session/tenant/provider authority.

Large or high-frequency bytes take separate paths:

- files, generated media, recordings, and retained evidence use object storage;
- terminal and desktop streams use the sandbox/provider transport or the
  dedicated relay edge for Connected Machines;
- realtime voice uses Codex or Azure Live WebRTC, or the AI Gateway WebSocket while durable
  ownership, ledger, delegation, context, and recovery remain in Opengeni;
  the voice lease freezes connector accounts at authenticated admission and
  supplies them to delegations and transcript handoff until its owner types a
  message during the call, whose accounts then apply;
- model token and tool events use the session event stream, not Temporal; and
- editable artifacts use their typed artifact authority and kernels rather
  than treating Office files or rendered output as mutable truth.

Realtime: [`run-lifecycle.md`](run-lifecycle.md); public transport:
[`../packages/sdk/README.md`](../packages/sdk/README.md). Azure Live adaptation:
`packages/sdk/src/azure-live-transport.ts` and `apps/api/src/azure-live.ts`.
Native ringing prepares session data and a microphone-free local SDP offer.
Only hosts advertising a native silent-audio gate, with matching server support,
also establish the provider connection in a call-bound `preparing` mode. That
mode does not pause chat work or publish call lifecycle events; Answer promotes
the winning phone and releases its held context bridge. Other hosts still acquire
the microphone and connect on Answer. Provider configuration caching, cleanup,
native capability requirements and the measured setup boundary are described in
[`realtime call setup`](design/realtime-call-setup.md).

### 4.3 Dependency direction

Process adapters depend on contracts and domain boundaries:

```text
contracts / config / network
          ↓
db / events / storage / documents / capabilities / provider leaves
          ↓
core / runtime
          ↓
apps/api and apps/worker

contracts → sdk → react → apps/web
```

Server-free clients: `apps/web` consumes SDK/React, never owning session/authorization
semantics. Embedded API/core/worker hosts preserve these boundaries.

Console appearance: `packages/react/src/app/lib/appearance.tsx`; pre-paint bootstrap: `apps/web/index.html`.
Managed/broker sign-in: `apps/web/src/components/signed-out-page.tsx`; authentication unchanged.
Its general pitch is the same on Sign in and Sign up (only the form changes): one headline and
the three engineering jobs. Below 721px it shows only a smaller headline above the form, and a
mouse or trackpad focuses the first field without scrolling the headline away. The page has no
Appearance control: while it shows, `useSystemAppearance` follows the system's light or dark
without changing the saved choice, which comes back after signing in. A host theme (Excel) still
wins. A footer shows only the operator's legal and support links, or Console's own line; with
neither there is none.
Workspace management: `packages/react/src/app/lib/workspace-management-location.tsx`; lazy settings
shell: `components/settings/workspace-settings-shell.tsx`, loaded only for management
destinations.
Excel add-in pane: `apps/web/office/` (its own Vite entry), served with its manifest by the
web server; its live-workbook relay and `excel_run` live in the API. See
[`excel-addin.md`](excel-addin.md).

---

## 5. Runtime spine: session → turn → attempt

### 5.1 The three identities

| Identity | Meaning | Lifetime |
| --- | --- | --- |
| Session | Durable conversation, workstream, policy, visibility, and compute context | Until archived or safely deleted |
| Turn | One accepted human, machine, goal, schedule, approval, or recovery unit | Until logically settled |
| Attempt | One physical worker execution of a turn | Until completion, interruption, loss, or replacement |

A new attempt need not mean a new prompt; a new prompt creates a new turn.
This distinction enables worker-death recovery without duplicate external effects.

Semantic naming is attempt-owned auxiliary work: pending titles and exact-session
policy authorize one bounded, tool-less request, parallel to the main stream and
separately metered. Normal completion joins it before atomic settlement;
exceptional/cancelled exits abort and join, persisting completed title results
and checkpointing their separate Codex request custody before failure recovery
is evaluated. Pending/unknown requests retain their replay fence. Generic title
writes lose to human renames. Runtimes without this seam serialize `set_session_title`.

`packages/db/src/session-execution-policy.ts` projects defaults;
`packages/db/src/session-model-settings.ts` records boundaries, preserving accepted
execution. [Semantics](mcp-surfaces.md).

Active-source message-point forks preserve the current active model-history
prefix through the selected boundary, including authenticated compaction summaries.
Existing exclusive tenancy and workspace/source row locks
serialize validation/copying against history writers/compaction. Source execution
and whole-session fork quiescence stay unchanged. [Details](organization-tenancy.md#forking-at-a-message).

### 5.2 Lifecycle overview

```mermaid
flowchart LR
  Input["Human/API prompt or durable machine input"]
  Turn["Accepted logical turn"]
  Attempt["Claimed exact attempt"]
  Run["Model and tool loop"]
  Action["Approval / human input / capacity / recovery"]
  Settle["Atomic settlement"]
  Idle["Idle or next durable obligation"]
  Failed["Failed but revivable"]
  Cancelled["Terminally cancelled"]

  Input --> Turn --> Attempt --> Run
  Run --> Action --> Attempt
  Run --> Settle --> Idle
  Settle --> Failed
  Settle --> Cancelled
  Idle --> Input
```

Send and Steer create durable turn intent. A normal human Send is promoted to
Steer-equivalent replacement only when the active, unpaused, admissible branch
is waiting with no live attempt: in `requires_action`, or in
`waiting_capacity` on a parked provider turn (`sendTakesOverActiveWait`);
checked-out queue edits, paused sessions, and other active lifecycle states
keep ordinary Send ordering. Human prompts are the reorderable
queue surface; machine-origin inputs remain typed records and join a turn only
through the claim transaction. A `requires_action` resume preserves that rule
without violating provider protocol: it first writes the interrupted
call/result pair, then re-enters the exact attempt claim to attach only machine
input whose durable pending-event sequence was inside the resume attempt's
frozen start boundary. Pause blocks
admission without pretending that physical execution has already stopped.
Cancel fences a session subtree and is terminal for the affected sessions.

A definitive API-key credit refusal parks the accepted turn on the same durable
capacity waiter as an unusable subscription account. Ordinary machine inputs
remain pending and do not advance the provider recheck timer. See
[Run lifecycle](run-lifecycle.md) for the exact-turn resume and notification rules.

Steer inserts ahead of every queued Send and replaces the current direction.
The newest direction wins: a Steer takes over from the current turn only when it
was given after that turn's own message, on the session's event sequence: its
latest `session.control.steer_requested` event, otherwise its `turn.queued`
event. Steers waiting together are claimed in the order they were given, whatever
their queue position (`selectQueuedSessionClaimBatch`, `steer-order.ts`): a run of plain
ones in one claim on the last one's policy, and any other (a voice delegation, a
message with files or from another person) as its own turn, which hands over to
the next before its first model request. So the newest Steer decides with every
earlier one in its history, and none runs after it. An Agent Steer follows the
same rule; one given before a turn that takes no session updates in stays pending
and runs after it.
Two kinds of Steer cannot start, and neither holds that order up: the claim of a
newer one that can run reads them first, in the order given
(`earlier-messages.ts`). One waits for the personal machine's owner. The other was
refused at claim (a grant is missing, its sender lost access) and carries
`metadata.claimRefusal: "refused"`; reading a message needs none of what refused
it. Their turns end `superseded` in the claim transaction, like any earlier
Steer's. When a claim is refused while a newer Steer that can run already waits,
the chat is not blocked: the workflow claims that one next. Only the turns the
failed claim names are refused, so recording it again changes nothing
(`blockSessionWorkBeforeAttemptClaim`). A message of either kind whose sender has
provably left the workspace by then is not read. Proof is the organization's own
record of them, giving no access here (`namedSubjectLeftWorkspace`); someone it
has no record of, known only from a host's signed token, has not provably left.
Its turn ends `cancelled` with reason `authority_changed` and a
`session.queue.changed` delete, as a Stop ends a waiting message it cannot give
back. A model, credit or usage limit never refuses a claim; that turn starts and
enters its capacity wait. When the newer Steer fails for good before its claim,
nothing newer took effect: the older one stays queued and refused, is next again,
and runs if access has returned when it is tried. That failure also fails the
chat, so access returning later does not start it by itself; the next Steer reads
it first, or someone sends it now. Refused Steers with nothing newer run in order
when access returns.
An ownerless current turn (approval, human input, recovery or capacity wait) is
superseded at once. A live running attempt is not interrupted: Steer writes no
`session_attempt_interruptions` row, records `deferredUntilModelStep` on the
Steer turn and its `session.control.steer_requested` event (`stopping: false`),
and the attempt keeps authority. Model-call admission, which runs before every
model request, reads `hasPendingSteerForTurn` (a queued user/API turn with
`delivery: "steer"`, or a pending agent Steer instruction). When one exists,
admission throws `ModelStepHandover` before the request leaves the worker.

At the next claim, an already-queued leading run of plain, never-started Steers
from the same initiating person shares one replacement attempt. Each message
keeps its own accepted-time history item and goal snapshot; all but the last
are settled as superseded without a worker attempt. The last turn alone owns
execution settings, credentials and grants. Files, personal-resource attachments,
scheduled or previously started work, realtime delegations, another initiator,
and ordinary Sends stop the batch; grants and files are never combined.
Pending machine inputs are delivered once against the final turn, after all
batched user messages. This can move a pending update later than the former
one-at-a-time claim order, but never changes an existing history prefix.
Claim and pre-claim failure settlement share target selection, so rollback or
failure cannot accidentally settle the first message for an error in the last.
There is no debounce: a Steer accepted after claim still uses the next-step
handover above. Batch supersession receipts carry `beforeAttempt: true`, so
they do not create empty UI responses without hiding real handover text in a
partial timeline. Conversation monitoring and search share the canonical prompt
visibility predicate: the server-written batch supersession receipt proves its
message was consumed, including after compaction or archival purges history.
Queued, withdrawn and admission-rejected prompts remain hidden until consumed.

The turn does not wait for that boundary on its own schedule. A Steer watch
per attempt (`steer-watch.ts`) subscribes to the session's live events
(`session.control.steer_requested`, `session.queue.changed`,
`system.update.pending`) and re-reads the same predicate on each one. In case a
live event is lost, each turn worker reads every 3 seconds, once per workspace
for all its running turns there (`running-turn-checks.ts`), whether an attempt was
interrupted and whether something waits that may be a Steer; the watch then
reads its own predicate, at most every 10 seconds. While that shared read is
not up to date, the watch rechecks alone every 10 seconds. The turn heartbeat
(`turn-heartbeat.ts`) uses the same read: with live events and the read both up
to date it beats every 15 seconds, only to show that the worker is alive, and
otherwise every 3 seconds or faster. Admission's own Steer read runs
alongside its slower checks, so when the watch has already fired, a negative
admission read is read again before the watch is re-armed as withdrawn, and a
re-armed watch reads at once (events that arrived while it was tripped were
not acted on). When a Steer waits it does two
things. A model request that is still generating is cut short: its abort
signal fires with `ModelPreemption`, and the transport ends the stream with a
`response_done` (`providerData.opengeniPreempted`) that keeps only the
assistant messages the provider had already completed (Responses
`output_item.done`, Claude `content_block_stop`); unfinished text, reasoning,
hosted tool items and tool calls are dropped, and since the Agents SDK runs
tools only after a response completes, none of those calls had started. Long
foreground waits return early with their live handle: an `exec_command` or
`write_stdin` wait leaves the tool-cancellation fence's loop and takes the
normal adopt or running-banner path, and `command_wait`, `command_read` and
`session_wait` return their current result (`session_wait` reports kind
`steer` in `ownPendingUpdateKinds`). Short tool calls simply finish. A Steer
stops nothing that outlives a turn: processes adopted as session background
commands (servers, builds and long commands on Modal, Connected Machines and
other remote backends) keep running after the handover. A turn-scoped process
stops at the handover exactly as it stops at the end of any turn, which its
tool result already says: a worker-local handle on local or Docker (an
in-memory table on one worker, while the next turn may run on
another) or a bare interactive shell on a managed backend (it never exits on
its own, so adopting it would keep the box warm). Making those outlive a turn
is a process-lifetime change for every turn end, not a Steer rule; see
`docs/run-lifecycle.md`. The SDK routes the handover through its run error
handlers like a turn cap, so the
run finishes normally and every event of the completed step, including all of
its tool results, reaches the consumer. The worker then settles the turn
`superseded` (`turn.superseded{reason:"steer", atModelStep:true}`) under the
settlement precondition `requirePendingSteer`, re-checked under the session
lock, and the Steer is claimed next on the unchanged history. A cut-off
request's unfinished streamed text is recorded as `cutOffText` on that event for
the timeline only; it never becomes model input. If it was
withdrawn in between, nothing is written and the turn rebuilds its input from
durable history and keeps sampling. Steers that wait on the same boundary keep
their send order, and a Steer turn that finds another waiting Steer at its own
first admission hands over before any inference, so the next model request
reads them together. The session screens show a Steer only as the person's
message: the timeline draws it where it was sent, closes the handed-over turn
quietly and continues with the Steer turn's work, and the queue surfaces list
nothing for a waiting Steer (the queue snapshot excludes a turn accepted for
steering). A turn that a Steer replaced while it only waited (an approval, a
question or capacity; its `turn.superseded` names `targetTurnId` or
`targetUpdateId`) also closes quietly, and its approvals stop being
actionable. A queued Send is unaffected and still runs after the whole turn.
An automation that continues a chat gets the same handover with
`overlapPolicy: "steer"`, the default for new automations (saved automations
keep their choice). While a turn that one of its runs started is still
running, its next run (a `scheduled_occurrence` update for a dispatched run of
the same automation) counts as a waiting Steer for that turn only: the shared
predicate behind `hasPendingSteerForTurn` matches it, so the steer watch, the
model-step admission and the `requirePendingSteer` re-check all treat it like a
person's Steer, and the run is then claimed on the unchanged history. A turn
anyone else started (a person, a goal continuation, another automation) never
matches, so the run waits for it as a queued run does, and it never closes an
approval, question or capacity wait: it hands over at the first model step
after the wait resumes.

An automation may also interrupt the chat whoever started its turn:
`steersAnyTurn: true` beside `overlapPolicy: "steer"`, off by default. Its runs
then behave like an agent's `session_steer`, through the same path. The
dispatch decides once per run, in the transaction that delivers it, and records
the answer as the run's `steerOutcome`. `interrupts` counts as a waiting Steer
for any running turn: the shared predicate matches it, the step's tool calls
finish, a response being generated is cut short with its finished items kept,
and an approval, question or capacity wait is replaced at once
(`resolveWaitingSteer`; a pending approval's call is not run). A wait whose
answer or approval was already accepted is never replaced, by this or any other
Steer: the turn resumes, applies it, and hands over at its next model step. If
that resume is refused for good, for example because access to the machine was
withdrawn, the chat's admission block says so and the Steer replaces the wait
after all, whether it came before or after the refusal; the typed answer stays
in the chat as the question's result. A refusal that passes by itself, such as
a lock timeout, sets no block and leaves the wait as it is.

Runs and ordinary queued messages take turns: a run is claimed before them, but
a message that has waited for one interrupting run goes before the next
(`queuedMessageGoesBeforeRun`). It runs as a turn of its own, with its own
files, model, approvals and sender, and the next run leaves it alone until its
first model step is done. While such a message waits, a run at work also
finishes its turn: another run could not start before the message anyway. After
that a waiting run may interrupt it like any person's turn. The interrupted
turn ends there, with everything it did kept in the chat, and the run's own
instructions ask the agent to finish that work and answer any message still
without an answer (`SCHEDULED_OCCURRENCE_INTERRUPTS_GUIDANCE`). The newest
direction wins, as between a person's and an agent's Steer: a message a person
steers after the run arrived is read first, and the run follows it. A run its
claim would refuse, for example because the chat's tools changed since the
dispatch, never ends a turn. The run waits like plain `steer`, and says why,
when the identity it runs as may no longer control the chat (`waits_no_access`;
also checked when the option is saved), when the chat works on somebody else's
personal machine (`waits_personal_machine`), or when every event of the run
happened in this chat itself (`waits_own_event`), so a chat can't keep
interrupting itself that way. A paused chat stays paused: unlike
`session_steer`, which resumes it, a run is refused there whatever its overlap
choice. A run is one update in the chat however often its dispatch is retried,
so it interrupts at most once, and event batching, the hourly limit and loop
protection apply before a run exists. An older release reads the task as plain
`steer` and ignores the flag. If it changes `overlapPolicy` and leaves the flag
on, the flag reads as off.

`steerQueueItem` with `interrupt: true` (an API option on the Steer's turn as
`steerMessage` returned it; the web and React Native surfaces no longer offer
it)
keeps the earlier behaviour: it inserts the interruption row, moves the row to
the head and stops the live attempt now, including tool calls in flight. The
workspace setting `busySend` (`steer` by default; a workspace that never saved
it reads as `steer`) and the composer's `busySend` option (`queue` when a host
passes none) only choose which of the two an ordinary Send uses while a turn
runs.
Under `busySend: "steer"` the composer does not decide from its own copy of the
session: it submits `delivery: "steer_or_send"` (on the Steer route or a draft
submit), and `submitHumanPromptInTransaction` resolves it under the same branch
and queue locks that start and settle turns. It becomes a Steer when the branch
is active, not admission-blocked, the message is not waiting for a machine owner,
and either a turn is active or a runnable queued turn is about to start; in that
"just starting" case the Steer is ordered behind the first runnable turn (and any
Steers already behind it) so that turn claims first and hands over at its first
model step, or as soon as it stops in an approval, question or capacity wait
before one. Otherwise it is a plain Send: an idle session starts a turn and a
paused one queues without being resumed. Only the resolved `steer` or `send` is
recorded on the event, turn and routing; the request hash keeps `steer_or_send`,
so an exact retry replays the first decision and the same key with another
delivery is refused.

`delivery: "add_or_send"` (Steer route only, Send's permission, receipt action
and limits) adds a message to the running turn without replacing it. It is
admitted as a queued Send that never steers or takes over a wait; under the
same locks, `turnAdditionTargetInTransaction` (`packages/db/src/turn-additions.ts`)
marks the carrier turn `delivery: "add"` with `addToTurnId` when the running
turn may read it as its own sender's input: same initiator, reserved context,
billing origin, connections, effective execution policy and grants, no
resources of its own, and nothing runnable queued ahead of it. Model-call
admission reads pending additions next to a pending Steer (a Steer wins) and
ends the stream at the step boundary; the worker makes the step durable,
`absorbPendingTurnAdditions` appends the messages after the history under the
attempt's write fence and settles each carrier `turn.superseded`
`{reason: "steer", targetTurnId, beforeAttempt: true, delivery: "add"}`, and the
same turn continues. Nothing is interrupted and no approval or question is
closed; while a question is open, additions wait. A carrier the turn never
reads (it ended first, or an older worker runs it) runs as its own next turn.

Active compaction is the other exception: while a claimed standalone
compaction is running, or an ordinary attempt's latest compaction landmark is
`session.context.compaction.started`, Steer is accepted without inserting the
interruption that would fence the terminal checkpoint write. A durable
`compacted` or `skipped` landmark becomes the handoff: the ordinary turn settles
`superseded` before another model request, while standalone maintenance completes
and the waiting Steer is claimed next. Pause and Cancel retain immediate
interruption semantics. Automatic starts also maintain one content-free private
pending projection keyed by exact attempt; terminal landmarks, attempt closure,
and active-attempt replacement clear it so control-worker alerting survives
turn-worker loss without exporting session identity.

Pause and Resume are desired-state commands with durable semantic receipts. A
fresh key allocates a control revision, events, interruptions, and wakes only
when it changes direct blocker/override truth or repairs an uncovered lifecycle
effect. Effective state alone is insufficient: a later ancestor Pause must
invalidate newer descendant Resume overrides, and a narrower child Pause under
an inherited blocker remains a real change. Exact idempotency retries stay
`replayed`; represented intent with no repair stays `unchanged`. Human prompt
boundary retries also preserve committed truth across mutable prechecks: before
surfacing a pre-reservation model, limit, resource, or attachment failure, the
retry takes the actor/key prompt-operation fence and rechecks the completed
receipt so an overlapping committed Send or Steer is replayed exactly once.

New accepted work can revive failed sessions; cancellation remains terminal.

Operational database failure after claim, before turn-start completion,
revalidates the immutable attempt through ordinary same-turn recovery and bounded
redispatch. A lost claim response revealing the exact active attempt follows that
path. Permanent database/state faults remain terminal; model, tool, or provider
work is never replayed or requeued.
Running-turn own-database connection loss, including postgres.js lifecycle
closure codes and raw RLS transaction admission/settlement errors, enters that
same exact-attempt recovery lane. Physical writer and unknown-tool-outcome
fences remain authoritative; database transactions are never blindly replayed.
See [`run-lifecycle.md`](run-lifecycle.md) for the closed outage classes and
provenance boundaries.

Transient provider recovery uses a durable consecutive-failure streak, not lifetime
failures. An exact-current-attempt model completion atomically clears that streak
with its timeline event; only then does the worker clear its in-memory copy.
Late attempt evidence cannot replenish the retry budget. See
[`run-lifecycle.md`](run-lifecycle.md) for pacing and exhaustion semantics.
Confirmed, structured Claude overload uses that same durable count and clock,
with at most 15 retries inside a 15-minute recovery window and a pre-dispatch
deadline check. Display labels or overload keywords do not grant this policy;
other failure classes keep their existing budgets and capacity semantics.

### 5.3 Goals, schedules, automations, and child work

All producers use the ordinary session/turn runtime:

- an active **goal** creates a durable continuation obligation;
- a **scheduled task** freezes one accepted occurrence and its execution
  authority before dispatch;
- an **automation** authenticates an external event, freezes the matching
  trigger revision, and creates an ordinary session/run; and
- a **child session** is a normal session with explicit lineage, depth, compute,
  visibility, and initiating-authority rules. Omitted child resources inherit
  repositories only; file attachments require explicit selection, and an
  omitted Sandbox Environment or vault policy resolves like any new
  session rather than copying the parent's, though a child's vault policy can
  never be wider than its parent's (see
  [`nested-agent-depth.md`](nested-agent-depth.md)).

Schedule indicators include authorized reusable-session targets and paused schedules; the API filters by `sessionId`.

Scheduled first-party selection follows the ordinary session model: explicit
choices stay fixed, while default-following resolves current workspace/deployment
defaults at admission. Permission ceilings remain unchanged. Generated reusable
chats retain that intent; an accepted occurrence retains its exact catalog.
Ordinary `notify_user` notifications reach the calling turn's initiating human,
not the destination chat's creator. A turn with no human has no default recipient.

An inbox item posted again under the same key follows one rule for every kind
(`opengeni_private.inbox_item_reopens_v1`, migration 2144): a settled or
withdrawn item opens again; one the person dismissed opens again, unread and
with its alert, exactly when there is something new to read or it became
time-sensitive; an unchanged repeat stays dismissed; an open item changes in
place without an alert. The database decides under the item's row lock and
leaves the outcome of a posted notification in the transaction-local setting
`opengeni_inbox.notice_outcome`, which `notify_user` reads before the post
commits, so an agent is never told that a hidden post was delivered; a schedule's late
note, filed at once under a newer run's, counts as not delivered. Each reply is
a new message, even in the same words. The notice of a chat waiting for
capacity compares the facts it was built from: a dismissed one comes back for a
new reason, never for another expected time.

A schedule's notes to that person form one thread (`schedule:<task id>`,
migrations 1954-1957): the thread is the posting turn's timed, manual or first
run, or else the run the scheduler started the chat for, while no later run of
the schedule exists. Event-triggered runs never thread; each event is its own
alert. When a note from another run opens, it resolves the thread's open notes
from earlier runs with `superseded_by_item_id` set, so one current note stays
open, counts and alerts; a repeat keeps the snooze of the note it repeats
unless it is time-sensitive. A note from an older run that lands after a newer
run's note (overlapping runs) is listed under the newer note and alerts
nothing, unless it is time-sensitive; a time-sensitive one that takes over
keeps the newer run's place, so a run between the two can't bury it. A note
from before 1957 is ordered by its chat's run. The replaced notes stay in their chats
and the inbox lists the newest 20 on the current note as `thread.earlier`,
with `thread.earlierCount` kept on the note. One run's own notes, connection
cards, notes to other members and notes posted without a turn never supersede
each other. A note that repeats the title and message of an unread note it
replaced alerts no phone unless it is time-sensitive; any other carries the thread as its push
collapse key and its place in the thread (`threadOrder`), so an iPhone keeps one
notification per schedule, and on Android, where each alert keeps its own
identifier so a dismissal names exactly one, the app clears a thread's older
alerts on its next inbox read; a push for the thread still waiting to be sent or
retried is dropped once a newer one for the same phone is queued (in the order
they were queued under the thread lock, from a sequence), and only one of a
thread's pushes to a phone is sent at a time (a send ends before its claim's
lease does), so a late retry never replaces the current alert. Every inbox change hints only its recipient's open
apps (`workspace.inbox.changed` on the workspace live stream, and again after a
lost connection), and `GET /v1/inbox` returns `attention: {needsYou, updates}`
over its items and notices; billing notices are not counted. The web rail, the
desktop Dock and the phone derive their badges from the same `inboxAttention`
rule, and every badge number counts only what waits on the person
(`inboxBadgeCount`: questions, approvals, paused goals and connection cards,
read or not, so opening the Inbox never lowers it; on the web rail also the
active organization's billing notices that need them). Unread updates (notes,
replies, notices, and on the rail other unread billing notices) show as a dot
on the Inbox, with no number, on the web rail and the phone's tab bar; the
Dock and the phone's app icon show the number only.

A workspace that turns on decision cards also gives each person one ordered
stack that agents post to and that answers into the chat as a message. Canonical:
[`decision-cards.md`](decision-cards.md).

Conversational schedules default to the signed calling session. Existing-session
messages inherit the destination's execution settings at admission and run on its
model settings as they are when their turn is created, while account choices
retain the schedule's own captured authority. Separate-agent modes are
explicit. Narrow message edits and server-owned retargeting preserve omitted data;
execution-digest comparisons guard concurrent edits. See
[scheduling messages and editing destinations](scheduled-task-access.md#scheduling-a-message-in-a-chat).

Schedule saves commit a reconciliation receipt with the task. Under the same
per-schedule lock as deletion, `apps/api/src/temporal-schedule-sync.ts` reads
the task, clock revision and receipt together. It retires only that receipt.
Failed writes compensate only the exact saved task; transport failures can
still have an unknown remote outcome. Fresh clock admission checks the
revision under the task lock; accepted producer replay keeps its snapshot.

Pre-admission refusals are immutable [run receipts](scheduled-admission-diagnostics.md); key-created schedules are ownerless; see [runs waiting on a person](scheduled-task-access.md#runs-waiting-on-a-person).

Scheduled turns inherit the session tool policy when `tools` is omitted;
`tools: []` remains an empty override. Standalone scheduler-owned turns use a
`user`-role task boundary with immutable task/run/update IDs. This conversation
role grants no human authority: scheduler initiation and causal-human/connection
snapshots remain frozen. Occurrences attached to human/API turns retain the
internal `system` envelope.

The `skip` policy locks and admits only idle existing/reusable sessions. Status,
goal reset, run settlement and update append share a transaction; admitted work
sets `queued` even when pause or realtime ownership withholds its wake. New
sessions admit their creating occurrence.

Pause/delete establishes a first-claim cutoff: runs without a scheduler-owned
turn become skipped, while already claimed turns remain recoverable. Deposit,
claim and task lifecycle locks serialize this decision. Resume never revives
pre-pause deposits, and a delivery fence rejects updates for terminal runs even
from old workers during a rolling deployment.

Admission and provenance differ; logical turn, attempt, event, recovery, and
usage boundaries remain shared. No parallel agent engine is created.

Canonical: [`goals.md`](goals.md), [`automations-and-events.md`](design/automations-and-events.md),
[`nested-agent-depth.md`](nested-agent-depth.md), and
[`reliability-fixes.md`](reliability-fixes.md).

### 5.4 Approval and structured human input

Tool approval and structured human input durably interrupt execution. The worker
retains exact protocol state without pairing unfinished calls into model history.
Responses bind the pending request, target turn, execution generation, requester,
and current authorization.
Pending secret questions project save destinations separately from the frozen
question. The database shares the asking turn's vault reach between this
projection, answer admission, and live-attempt reference resolution.
Verified external users acting through `asUser()` with `secrets:write` can
answer into their own vault when that reach permits it; this does not confer
native sign-in for other cards.

See [Tool approvals](tool-approvals.md) for canonical policy, portable review and durable programmatic continuation.

Tool approvals are human-only. Agent-session authority may permit answering
another session's structured human-input request, never self-approval of tools.

Canonical: [`human-input.md`](human-input.md),
[`agent-session-authority.md`](agent-session-authority.md), and
[`run-lifecycle.md`](run-lifecycle.md).

### 5.5 Model, tool, and compute preparation

Accepted turns freeze model choice, provider/deployment routing, billing,
governance, initiating authority, and tool/connection delegations. Recovery
reuses these snapshots, never mutable workspace defaults.

Chat streaming completion is checked in `packages/runtime/src/model-provider-routing.ts`
before the SDK can release tool calls: transport EOF alone is not completion.
Missing primary-choice finish evidence stops without automatic replay; see
[`model-providers.md`](model-providers.md).

Built-in tool and MCP-server defaults inherit independently when their
`settings.sessionToolDefaults` key is absent. Arrays, including empty ones,
remain exact selections; atomic settings updates use `null` to remove only
that override. The UI requires deliberate customization, exposes partial
selections, and keeps plugin/built-in defaults independent.
`packages/db/src/workspace-tool-defaults.ts` owns persistence. Deployment
ceilings apply; defaults never rewrite sessions or accepted attempts.

Fresh provider-qualified Gateway/OpenRouter/Opper selections recheck the exact active
slug under the catalog's shared transaction lock before committing a session,
turn, task, or occurrence. This covers fresh sessions, explicit switches,
new/materially reaccepted schedules, and fresh generated-session occurrences.
Deployment-curated
workspace models retain public provider prefixes but have no mutable custom row
and bypass this fence. Retirement holds the exclusive counterpart. Accepted
work, exact replays, same-model/existing-session continuations, and
administrative-only task/trigger/binding edits retain definitions. Committed
keyed session shells replay before active-only checks.

Human preferences freeze causal identity; command/timeout successors retain
immutable receipts, distinct causal claims and live personal-grant admission:
[lifecycle](run-lifecycle.md).

`session_turns.initiating_human_subject_id` alone never authorizes:
`artifacts:publish`/archive/restore require exact mutation fences, which pure
service work passes like any run. [Lifecycle](run-lifecycle.md).

All model/Codemode calls share current authorized catalogs, execution fences and
approvals across backends/loading paths.

For turns using deferred MCP disclosure, the worker starts non-eager preparation
at main provider dispatch or earlier real tool/recovery demand. The runtime also
starts it on a substantive provider response when no dispatch hook is available.
One completion fence owns tool readiness and cleanup; closing before start does
not create unused connections. Explicit provider-dispatch preparation also
defers catalog construction and persistence when every server already joined
the required/eager connection barrier. Those connected servers keep their
frozen first-request schemas; an unfinished catalog alone does not imply an
unknown server catalog or expose an extra conditional search router.
Embedded callers keep immediate background
preparation by default. Factory-created attempt catalogs are detached immutable
snapshots whose exact identity can reuse verification; deserialized catalogs
still receive full structure and digest checks. Gateway input/output validators
compile together on the first call to a tool, before authorization or execution,
against its preparation-time schema snapshot. Unused tools do not compile;
schema compilation failures are retained for that tool, not argument-repair
errors or a failure of every catalog entry. See [startup decisions and measurements](design/typing-turn-preparation.md).

Always-visible first-request local tools (closed set): `exec_command`,
`write_stdin`, `apply_patch`, `view_image`, `skill_read`, `repository_skill_read`,
`request_human_input`, optional [`code_search`](code-search.md), and optional
provider [`web_search`/`web_fetch`](web-search.md). `list_models` (lists, never
switches models) and [`privacy_facts`](privacy-facts.md) (privacy and
data-handling facts) follow the session's frozen first-request tools revision
(`sessions.first_request_tools_revision`, migration 1513): sessions from before
it keep both in every request; newer sessions find them through tool search by
exact name whenever the turn has the search router for other tools, and keep
them in the request when it does not, so they never bring the router on their
own. From revision 2, `tool_result_read` (the reader of tool results too large
to show whole) is in every request instead of behind search; earlier sessions
keep it deferred. `repository_skill_read` comes with the chat's repositories;
when the first one arrives mid-chat, the reader stays behind tool search so the
tool list does not change ([prompt epochs](prompt-epochs.md)). Authorized first-party harness control
tools (`opengeni__goal_*` lifecycle, `opengeni__command_read`/`command_wait`,
`opengeni__wait_for_input`) are also always visible; the `opengeni` server then
joins the first-request barrier. Other non-MCP functions/non-eager MCP schemas require search.

Web search is hosted by the model provider where the catalog declares it, or
worker-run through deployment-configured search and page-reading providers
(`web_search` / `web_fetch`, each an ordered failover list from one provider
catalog) where it does not. One shared plan (`webSearchToolPlan`) decides
both the worker's tools and the API's effective-tools projection; provider
calls are credit-billed per call when billing is active. See
[web search](web-search.md).
Included hosted-search evidence is projected request-locally by
`packages/runtime/src/hosted-search-evidence.ts` before model/portable-compaction
accounting: bounded untrusted facts, not a dependency on stored provider IDs.
Canonical hosted items remain unchanged.

Configured-router visibility never joins pending non-eager MCP preparation;
execution joins the exact catalog. Exposed routers remain in the prefix after
empty discovery.

Repository descriptors use sandbox-bound `repository_skill_read`, not managed
`skill_read`: [lifecycle](run-lifecycle.md).

Skills: `.agents/skills`; runtime bundles:
`packages/runtime/src/bundled_*_skills`. `scripts/sync-client-skill.ts` generates
client assets/docs from `.agents/skills/opengeni-client`; drift-tested.
Tools/host-gated `schedules`; shortcut sends only request/time zone.

Reading/management/host selection: [Skill design](design/skills-system.md).

Follow-up provider requests reconcile complete SDK history into durable call/results;
first requests flush nothing. Empty Responses terminals reconstruct observed
`output_item.done` by numeric `output_index`, without synthetic sparse-index
items; duplicates remain invalid.

Text-only turns need no compute provisioning/Connected Machine contact.
Filesystem/process/Git/browser/computer tools resolve exact current targets
and validate epochs/authority.

Nothing from a vault is injected into compute. `{{secret:…}}` references in
tool arguments resolve per call at the execution boundary, so vault and policy
changes apply to the next command without restarting a box.
Opengeni's own hand-off tools (sessions, messages, goals, schedules, notes,
Knowledge, artifacts, notifications and any new first-party tool) never resolve
them: they store or forward reference text, and the receiving work resolves it
at its own execution boundary. Only a short, justified list of first-party
tools receives values (`packages/runtime/src/secret-argument-resolution.ts`).
A shared service connection (a workspace API-key connection whose stored
headers are references) resolves in the connection resolver for each request,
as the `service_connection` vault principal with the workspace's own reach
(`packages/core/src/domain/vaults/service-connection-credentials.ts`; see
[`secrets.md`](secrets.md#shared-service-connections)).
Opt-in credential profiles (workspace, plus session additions children inherit)
name variables whose references the attempt's resolver turns into values for
each command's own environment at the same boundary
(`packages/runtime/src/sandbox/credential-profile-delivery.ts`); nothing is
written to config or kept on the box.
Connected-vault refreshes commit their mirror and status atomically against the
pre-I/O cache epoch; late overlapping results cannot overwrite a settled check.
The mirror encrypts the provider's optional username display hint separately
from field values, which remain provider-resolved rather than stored locally.
Managed 1Password creation preflights canonical link policy without retaining
trial rows or holding DB locks over provider I/O; post-create failures retain
the upstream identity for Link/Refresh recovery, never destructive compensation.

Persistent Responses connections share `packages/network/src/responses-websocket.ts`:
one conversation lifecycle, continuation fingerprints and transport diagnostics for
Codex, OpenAI API and Azure. Providers supply endpoint/authentication and framing;
only explicit main-conversation scopes own pooled sockets. Title side requests
leave that scope and retain HTTP, without changing their content or custody.
Automatic session titles have separately admitted metadata ownership:
`apps/worker/src/activities/independent-session-title.ts` and
`packages/db/src/session-title-operations.ts` own the durable title job;
`sessionTitleWorkflow` executes it independently of conversation handover.
The source attempt joins admission only. The job pins its source authority and
route, holds an independent operation lease, and settles retained usage and the
title compare-and-set atomically. Steer and cancellation do not cancel a naming
request already admitted to that job. See
[`independent-session-title.md`](design/independent-session-title.md).
Providers without socket support retain HTTP keep-alive. The durable worker owns
the step retry budget, with its last retry reserved for HTTP. Turn-only HTTP
selection survives recovery in turn metadata and never carries into a new turn.
The transport does not replay partial streams or bypass request custody.

Canonical: [`model-providers.md`](model-providers.md),
[`mcp-surfaces.md`](mcp-surfaces.md),
[`session-mcp-servers.md`](session-mcp-servers.md), and
[`connected-machines.md`](connected-machines.md). Vaults, references and
delivery: [`secrets.md`](secrets.md).

Configured agents retain discovery; `media` gates image/video guidance.
Discovery uses field-aware retrieval and optional generic decision-model selection.
The shared typed predicate/choice/score interface is `@opengeni/decisions`, used by
both discovery and the code-search judge. Deployment-owned Jev, OpenAI Decisions
or OpenRouter Decisions credentials are explicit, separate from conversational
models. The public stateless API reuses the same configured adapter, with an optional
independent public model category that defaults to the shared model and never
changes agent decisions. See [`decision-models.md`](decision-models.md) for configuration, usage and
verified provider boundaries; no ordinary-chat inference fallback is implied.
Native Responses routes retain hosted search and native function loading; generic
routes return compact alternatives and append selected schemas after the result.
Catalog changes never rewrite prior items or the first-request tool block.
`tool_list(view:"groups")` is an explicit source/resource directory, not a prefix.
Unmatched `tool_list.namePrefix` returns empty pages plus bounded authorized
suggestions, never schemas/authority; exact `tool_search` resolves them.

### 5.6 Files, knowledge, and artifacts

A file attached to a human prompt is eager model/compute input only for that
accepted turn. Accepted private uploads gain session read grants; original ownership
and Drive ACLs remain unchanged. Browser and agent reads enforce session access.
See `docs/session-attachments.md`. Generated media follows paid-operation and retention fences.

For pasted text the worker records the first display choice per attachment on
the history row, separately from the canonical item. The choice survives
replay and retention, not changes to file access. See [attachment replay](run-lifecycle.md#operational-notice-and-attachment-replay-stability).

An app-shot is an image upload whose `files.app_shot` column records the captured
window (app, title, capture time, accessibility text up to 32,000 characters, and the
machine and window ids when that computer is connected, plus a browser window's page address
and the browser profiles connected from that computer). It is written once with the
upload and never changed. `renderAppShotForModel` (`packages/contracts/src/app-shot.ts`)
appends it as untrusted data right after the screenshot, inside the user message it was
sent with, so earlier request bytes never change. See
[desktop app](design/desktop-app.md#app-shots).

Knowledge is the product destination for retained sources and findings, with
Library, External knowledge, Instructions and Review tabs on the Knowledge page (`/state`).
External knowledge (`?view=external`) uses the authorized Capabilities catalog and its
account setup pages. Connecting a source provides on-demand tool access within
the chat’s permissions and does not import documents into the Library.
`apps/web/src/components/knowledge/knowledge-page.tsx` owns that page's
navigation, including old Files, Skills, Memory and Documents links (a Documents
`?authority=` link keeps its scope as the Library filter). Agent learning has one
home per scope in the web app: workspace and private-chat defaults on Settings > Agent learning (also opened
from Knowledge's ⋯ menu), and one
chat's override in the session dock's Settings tab beside its identity and
capabilities (`packages/react/src/app/components/session/agent-configuration-panel.tsx`);
the composer's Chat settings opens that tab. Groups appear
as collections; detailed finding types are optional browsing metadata. File previews, revision-pinned
citations and shared groups connect information from different sources without
changing its ownership. Connector ingestion runs through ordinary scheduled
agents with frozen source selections and Agent learning policy. Attempt-bound
source tools retain files and prepare canonical source entries; agents save the
useful findings. Parsing and indexing remain mechanical services. Original bytes
and search caches have separate storage jobs. Review controls
publication, while action permissions remain independent.

Knowledge reads evaluate evidence visibility for the complete matched candidate
set through `knowledge_revisions_visible`; scalar readers use the same helper.
Keyword nonmatches can be excluded first because their rank is per revision,
but access filtering still precedes ranking, cursor selection and pagination.
Dependency cycles terminate with recursive `UNION`, and shared identities are
checked once within that read, never cached between statements. Existing
VOLATILE document/source ACL helpers keep their fresh-snapshot behavior; this
does not promise a single immutable snapshot across all nested ACL checks.
Accepted-agent session/turn/attempt SHARE locks remain held until transaction
completion, so reducing search work also shortens the event-writer lock queue.
Summary collection IDs use that same body-visibility helper with only the
`groupIds` input; they do not clone retained content or inspect discarded
relationships. Full entry bodies keep their complete visibility projection.

The recursive visibility statement runs through PL/pgSQL generic-plan reuse
without caching rows or authority. Its scoped plan setting restores on return.
Root and collection membership retain their original per-member visibility
checks and position before ranking and pagination.

Canonical: [`knowledge.md`](knowledge.md),
[`scoped-knowledge.md`](scoped-knowledge.md),
[`image-generation.md`](image-generation.md),
[`artifact-engine.md`](artifact-engine.md), and
[`artifact-collaboration.md`](artifact-collaboration.md).

The sidebar's links and groups are one `sidebar_layouts` row per workspace
default plus one per person's overlay (hide, add, order), merged and
access-filtered by `packages/core/src/application/sidebar-layout.ts` from the
pure model in `packages/contracts/src/sidebar-layout.ts`. Apps opened from it
render as pages (`apps/$appId/$`) kept open by `AppPages` in
`packages/react/src/app/routes/app-page.tsx`. Canonical:
[`sidebar-layout.md`](sidebar-layout.md).

### 5.7 Usage, limits, and billing

Organization credit alerts use `packages/db/src/billing-credit-notifications.ts`
for account-fenced crossing state and durable recipient receipts, and
`packages/core/src/billing-credit-notifications.ts` for the existing managed-email
transport. The control worker evaluates canonical general availability and
settled spend; the API delivers email and projects organization notices through
the existing inbox and billing-authorized routes. The standalone server owns the
delivery pump's startup and draining shutdown; composing request routes alone
does not start organization scans. Membership's invoker projection
keeps recipients current. Billing events never enter workspace feeds merely
because a recipient is a workspace administrator. See
[credit notifications](credit-notifications.md) for thresholds, delivery ambiguity,
API/SDK and the transaction-compatible top-up enqueue seam.

Opt-in automatic credit top-ups use the API's
`apps/api/src/billing-auto-top-up-maintenance.ts` keyset discovery loop and the
tagged billing webhook handlers. Both construct the same durable payment service
with `packages/db/src/billing-auto-top-up-notifications.ts` as the shared outbox
adapter. Fresh-charge activation is independent of recovery: reserved payments
and undelivered terminal notifications continue reconciling while the feature is
off. See [automatic credit top-ups](automatic-credit-top-ups.md) for consent,
canonical PaymentIntent recovery, tax-inclusive caps and the invoice boundary.

Connected subscriptions serve app-origin work on qualifying paid plans, with
no usage fee. API-origin work refuses them at admission and before model calls;
omitted API models skip subscription defaults. Origin is inherited by children,
goals and schedules, independently of the own-key fee configuration. A zero
own-key fee disables both its debit and its paid-credit gate. Existing internal
legacy funding terms remain unchanged. See [billing origin](billing-origin.md)
for the canonical admission seams, refusal codes and configured-fee behavior.

Model-scoped promotions retain offer identity and initial eligibility on each grant.
Audited `credit_promotion_policy_revisions` can update coverage for existing and
new scoped grants without a restart. Each paid call retains its admitted revision
for settlement; the next call reads current policy. `packages/db/src/credit-balances.ts` owns the general/promotional split and
eligible balance calculation. Model settlement charges the response's full price
after use (`applyCreditDebitAfterUse`), like other Opengeni-funded resources: it
serializes by account, consumes eligible grants before general credits, and
inserts `credit_debit_allocations` with the idempotent debit in one transaction.
Whatever grants do not cover is taken from general credit, which may go below
zero; later grants and top-ups net against it. A retry never charges a settled
response again, including a zero-cost or capped receipt from earlier releases.
Non-model resources spend general credits only.
Legacy grants remain unrestricted. Stripe checkout metadata records scoped status and initial eligibility
before the customer confirms; webhook and status recovery share fulfillment.
Deployment policy, activation order and customer flow: [scoped promotional
credits](scoped-promotional-credits.md).

Blocked account switches: [Codex rotation](codex-subscription-rotation.md).

Codex Responses cache affinity is a stable workspace/person cohort, independent
of the actual session's body key, socket and continuation chain. Unknown human
identity retains per-session routing. No prompt text or history participates in
the affinity calculation. See [cache-affinity design](design/codex-cache-affinity.md).

Provider-normalized calls freeze nullable provider/equivalent-credit comparisons.
`priced_cost_micros` is requested price, not debit; external calls record zero.
Telemetry/comparison prices cannot authorize capacity/debits. `agent.model.usage`
preserves accepted billing/Gateway authority; repair prefers it over legacy inference.
Its worker-set `purpose` names the call: `main` (the turn's own inference, including
the aggregate fallback), `compaction` or `session-title`. Older events have none.
Streamed main calls also carry worker-measured `timing` (whole milliseconds: pre-dispatch
work, first dispatch to first token and first text, first dispatch to terminal response)
on the event and on `model_call_facts`. A call that needed several requests (a transport
retry or a provider continuation) is measured from its first dispatch. The
pre-dispatch clock starts only at SDK model entry, never at a transport admission
recheck: native providers can recheck after dispatch. Older measurements could
therefore include the preceding response and tool work; they are not corrected on replay.
The first measurement wins on replay and repair, and absent or malformed values stay null. Output
tokens per second is derived, not stored:
`1000 * output_tokens / (duration_ms - time_to_first_token_ms)` when the denominator is
positive.

A request that fails after the provider processed it still bills the usage it
reports, but the run never sees a `response_done`: a Responses request that ends
as `failed` or `incomplete`, a refused or unusable Claude response, or a Chat
completion without a usable finish. The transport reports that usage through the
model-call lifecycle (`onUnsuccessfulModelResponse`) before the request fails,
streamed or not. A subscription transport that throws the terminal event attaches
its id, status and usage to the error. The worker records it as a `model_call_facts` row
alone, keyed by the provider's response id and marked in `response_status`, priced
for the provider-cost estimate but with `priced_cost_micros` zero: no usage event,
credit debit or token-cap use. A retry is a new response with its own row; the
same response is never recorded twice.

A response that is interrupted after the provider created it also bills, but
its usage is not fully reported. A stream that ends without a terminal (the turn
cancelled, the connection lost, an `error` event) is reported as `interrupted`
with its response id, streamed text and any usage the provider did report (Claude
reports the input when it starts), which replaces that part of the estimate
below; a request that ends before the provider created
its response (a refusal or rate limit) is not billed and is not reported. A
Steer that supersedes the turn ends the request with its own preempted
`response_done`, marked when the provider had already started streaming it.
Either way the call fact records an estimate with `response_status`
`interrupted` and `usage_estimated` true: the request's local context-part
estimate, scaled by the latest call of the same run whose usage the provider
reported (else that call's input tokens), with that call's input as cached
tokens, plus the streamed output text. Reasoning the provider never streamed is
not counted, and an attempt's first call has no cached estimate. The usage
event and charge of a preempted response stay what the provider reported.

A Claude response with tool calls that was cut off lets its turn continue (see
"Cut-off tool calls" in [run lifecycle](./run-lifecycle.md)), but none of its calls
run. Its usage is recorded once as an unsuccessful response's, without a charge,
and its `response_done` carries none. The session keeps the context size its last
whole response reported.

The control worker repairs missing call facts through the durable,
input-paged bootstrap and commit-coupled arrival queue in
`packages/db/src/model-call-fact-reconciliation.ts`; completed windows are not
rescanned. Each page commits its progress with its facts, and its database work is joined to
the activity's existing run deadline and cancellation. See the
[reconciliation lifecycle](insights-raw-usage-api.md#missing-model-fact-reconciliation).
Insights retains private/deleted/unmatched amounts. Details require actor
visibility and canonical selected-key/explicit-permission ceilings. Mask before
identity filters; hide session/Personal facets. Unknowns stay unknown; allocations
conserve totals. Unified GET usage/calls use `@opengeni/contracts/insights-usage`;
the [DB API](insights-raw-usage-api.md) documents gates, residuals, privacy and
hourly rollups and online backfill. Model-fact deltas maintain owner-only UTC-hour
aggregates; readers use exact raw predicates only at ragged edges and keep the
credit ledger independent. Its bounded 60-second successful-response cache reauthorizes
every hit and fences live permissions/visibility; normal statement cancellation
returns an actionable range-too-large error rather than a hung request.
Canonical unified reader: `packages/db/src/insights-unified.ts`. Legacy bundles:
`packages/db/src/insights-usage-bundle.ts`,
`packages/db/src/insights-model-bundle.ts`,
`packages/core/src/domain/insights-usage.ts`, and
`apps/api/src/routes/insights-usage.ts`.
Workspace Insights and Organization settings > Insights render one dashboard
(`apps/web/src/components/insights/usage-dashboard.tsx`) over the usage query
(`.../insights/usage`, group-by plus token-class and cost breakdown); the
adapter in `usage-adapter.ts` serves the older endpoints until every
deployment answers it.

Codex, Claude and SuperGrok use the provider-neutral subscription core for
selection, leases, quota, waits and recovery. Organization-owned connections
are scoped to the organization, selected workspaces or selected people;
pool eligibility is not a session-access grant. Accepted work keeps its frozen
authority through recovery. Legacy tables and snapshots are historical evidence,
not alternate runtime selectors. Vercel AI Gateway/OpenRouter/Opper BYOK keys
belong to workspaces or organizations; organization keys use encrypted FORCE-RLS,
inherit into same-organization shared workspaces, retain payer identity, and
never fall back across rails.
Cooldowns retain provenance: fresh usage repairs old quota refusals, not newer refusals or backpressure. Admission refreshes are bounded. Codex quota labels require explicit `/wham/usage` window
durations, never primary/secondary position. Headers lacking both durations cannot
update labeled cache; absent reset timing does not clear an exhausted window.

Claude account pools: [setup and quotas](model-providers.md#claude-subscription-usage).

Models' pooled-limit projection is read-only account telemetry, not allocator
policy. `packages/db/src/subscription-usage-pool.ts` scopes canonical accounts and
reads 30-day private observation/call history; `packages/subscriptions/src/pool-usage.ts`
owns pure weighting and reset-aware forecasts. Organization and workspace API
reads expose percentages and relative weights only. See
[pooled limits](model-providers.md#pooled-subscription-limits) for estimates,
retention, incomplete-history behavior and the inbox notice that the control worker
opens from the same forecast before a pool runs out.

Codex requires exact live credential leases and frozen accepted source/rotation
policy; recovery preserves that policy while current health governs capacity.
Shared-core local disconnect fences each physical request at an exact one-shot
reservation, removes persisted secrets atomically, and preserves already-admitted
response custody. Expiry and unknown outcomes are not remote completion receipts;
the next request checkpoints and re-places the same continuation. See
[`request-level disconnect`](design/codex-graceful-disconnect.md) for the admission
boundary, reconnect isolation and unsupported provider recovery.
[Allocator and picker rules](codex-subscription-rotation.md).
[Migration 0492 rollout](codex-subscription-rotation.md) requires drained processes and matching binaries.

Canonical: `packages/core/src/billing/`, `packages/runtime/src/usage-telemetry.ts`,
[`credit-boundaries-rollout.md`](credit-boundaries-rollout.md),
[`model-providers.md`](model-providers.md),
[`codex-subscription-rotation.md`](codex-subscription-rotation.md), and
[`supergrok-subscription.md`](supergrok-subscription.md).

---

## 6. Repository layout

Workspaces: `apps/*`, `examples/*`, `packages/*`. Bun consumes internal packages
from source; Connected Machine agent/relay use Rust Cargo workspace
`agent/`.

`examples/vue-conversation/app` has its own `bun.lock` and builds against the
published SDK, not repository source.

Manifests and `.changeset/config.json` own publication; this map describes responsibilities.

### 6.1 Applications

| Path | Package | Owns |
| --- | --- | --- |
| `apps/api` | `@opengeni/api-router` | Hono HTTP composition, middleware, routes, MCP transport, SSE, and API-side control adapters over core |
| `apps/worker` | `@opengeni/worker-bundle` | Temporal workflows, control/turn activities, agent execution, maintenance pumps, and worker lifecycle |
| `apps/web` | `opengeni-web` | Stock React/Vite operator console consuming the public SDK and React packages, including Opengeni Console under `/console` ([`opengeni-console.md`](opengeni-console.md)) |
| `apps/desktop` | `@opengeni/desktop-app` | Opengeni desktop app for macOS, Windows and Linux, built on `@opengeni/desktop` |
| `apps/browser-extension` | `@opengeni/browser-extension` | Browser attachment extension; a leaf client, not session authority ([README](../apps/browser-extension/README.md), [privacy](../apps/browser-extension/PRIVACY.md)) |
| `apps/site-gateway` | `@opengeni/site-gateway` | Cloudflare Worker serving published Sites on `<label>.<sites domain>`: host lookup, viewer sign-in cookies, signed forwarding to `/v1/site-runtime`, short generation-keyed HTML caching and edge headers; no authorization of its own ([README](../apps/site-gateway/README.md)). Self-hosted, the same code runs on workerd from the Helm chart ([`self-hosted-app-runtime.md`](self-hosted-app-runtime.md)) |
| `apps/mobile` | Standalone Expo app `opengeni-mobile` (own `bun.lock`) | iOS and Android client: web sign-in for its own app credential, accounts, workspace switching, settings, and push; a leaf client ([README](../apps/mobile/README.md)) |

The standalone `apps/api` entrypoint installs a one-shot fatal process
boundary before configuration or dependency startup. Startup failures,
unhandled promise rejections, and uncaught exceptions emit only reviewed
structural diagnostics plus an opaque correlation id, drain accepted OTLP
exports for a bounded interval, and then exit nonzero. The fatal log also
includes a reviewed cause class and code and up to three reviewed source
locations without requiring an exporter. Exception messages, raw stacks,
arbitrary fields and rejection values never cross the public telemetry boundary.
Embedded API composition does not install process handlers because its host
owns process lifecycle. One class is survivable once
the API is serving: an unhandled rejection that only reports a lost database
connection (`isDatabaseConnectionLoss` in `packages/db/src/persistence-errors.ts`:
SQLSTATE 57P01-57P03/08xxx, exact node-postgres socket-loss sentences, and
socket or postgres.js transport codes only when the failure carries database
origin, so the same codes from NATS or a provider fetch never qualify) is logged as
`api_unhandled_database_connection_loss` and the process keeps running, because
the driver has already discarded that connection. Background claim loops still
catch and log their own failures and retry on the next tick. On request paths
`app.onError` renders the same class as a retryable HTTP 503
`upstream_unavailable` with `details.code: DATABASE_UNAVAILABLE` and
`Retry-After: 1`; mutations also carry `outcomeUnknown: true` because the
connection may have dropped after a commit. Better Auth hides driver errors
behind a generic 500, so its session lookups run through
`withManagedAuthSessionLookup`, which recovers the logged cause.

### 6.2 Packages

| Path | Package | Owns |
| --- | --- | --- |
| `packages/contracts` | `@opengeni/contracts` | Cross-boundary schemas, enums, permissions, events, capability descriptors, and tokens |
| `packages/connect` | `@opengeni/connect` | Framework-neutral connection setup, navigation, polling and account-selection contracts |
| `packages/config` | `@opengeni/config` | Settings parsing, validation, defaults, and derived runtime configuration |
| `packages/network` | `@opengeni/network` | DNS-pinned, bounded credential-bearing HTTP transport, deployment exact-host private-network exceptions ([configuration](workspace-integrations.md#trusted-private-network-destinations)), and shared MCP OAuth discovery semantics |
| `packages/decisions` | `@opengeni/decisions` | Provider-neutral predicate/choice/score model interface and OpenAI/OpenRouter typed Decisions transports; no conversational fallback |
| `packages/jev` | `@opengeni/jev` | Existing Jev client, adapter to the shared decision-model interface, and provider-neutral `code_search` engine |
| `packages/core` | `@opengeni/core` | Framework-neutral access, domain, billing, and dependency seams |
| `packages/db` | `@opengeni/db` | Drizzle schema, scoped repositories, migrations, RLS posture, and role provisioning |
| `packages/orchestrator` | `@opengeni/orchestrator` | PostgreSQL orchestrator engine: fenced session leases, turn dispatch, wake-ups, pg-boss jobs, scheduled tasks, and cutover between engines; the apps define the workflows on top |
| `packages/runtime` | `@opengeni/runtime` | Agent construction, model routing, tool execution, history projection, and sandbox abstraction |
| `packages/events` | `@opengeni/events` | NATS event bus, auth callout/JWT support, fanout, and SSE formatting helpers |
| `packages/storage` | `@opengeni/storage` | Object-storage abstraction for files, recordings, and retained bytes |
| `packages/documents` | `@opengeni/documents` | Document parsing/indexing and authority-first hybrid retrieval |
| `packages/capabilities` | `@opengeni/capabilities` | Integration definitions, facets, local MCP bridges, and protocol compilers |
| `packages/tool-gateway` | `@opengeni/tool-gateway` | Protocol-neutral tool identity, cataloging, schemas, validation, authorization, approval classification, and execution |
| `packages/vaults` | `@opengeni/vaults` | Vault provider interface and registry, shell reference splicing, and secret test doubles |
| `packages/vaults-keeper` | `@opengeni/vaults-keeper` | Keeper Secrets Manager vault provider on the pinned official SDK (a fresh, filesystem-less SDK instance per operation, DNS-pinned requests), loaded only by dynamic import from the API and worker |
| `packages/vaults-onepassword` | `@opengeni/vaults-onepassword` | 1Password service-account vault provider (pinned `@1password/sdk`), loaded only by dynamic import from the API and worker |
| `packages/vaults-protonpass` | `@opengeni/vaults-protonpass` | Proton Pass vault provider that runs an operator-installed, version-pinned `pass-cli` under a scoped token in private per-token sessions, loaded only by dynamic import from the API and worker |
| `packages/vaults-bitwarden` | `@opengeni/vaults-bitwarden` | Bitwarden and Vaultwarden vault provider over the server's client API with the account's personal API key; decrypts locally, keeps no values, loaded only by dynamic import from the API and worker |
| `packages/codemode` | `@opengeni/codemode` | Attempt-frozen programmatic tool catalog and execution client |
| `packages/ogtool` | `@opengeni/ogtool` | CLI over the Codemode catalog and journal |
| `packages/cli` | `opengeni` | `opengeni` command-line interface: `agents deploy` (YAML agent files to an organization, through `PUT .../agents/by-key/:key/apply`), `agents export`, and `agents enable`/`disable` (Available in, through `PATCH .../agents/:agentId` with `expectedVersion`); ships the agent file JSON Schema (`schemas/agent.schema.json`, generated from `OrgAgentFile`) |
| `packages/codex` | `@opengeni/codex` | Codex subscription authentication, transport, and provider normalization |
| `packages/xai-subscription` | `@opengeni/xai-subscription` | SuperGrok/xAI subscription authentication and transport |
| `packages/antigravity-subscription` | `@opengeni/antigravity-subscription` | Google Antigravity subscription request context and Gemini transport |
| `packages/subscriptions` | `@opengeni/subscriptions` | Pure provider-neutral subscription policy: settings, eligibility, placement, failover order, quota model, adapter types |
| `packages/github` | `@opengeni/github` | GitHub App installation discovery, proof, and token operations |
| `packages/interaction` | `@opengeni/interaction` | Provider-neutral browser and computer interaction control |
| `packages/browserd` | `@opengeni/browserd` | Placement-resident browser controller and audited browser adapter |
| `packages/artifact-tool` | `@opengeni/artifact-tool` | Editable document, spreadsheet, and presentation authoring facade |
| `packages/artifact-kernel-wasm-document` | `@opengeni/artifact-kernel-wasm-document` | Lazy document WASM kernel distribution |
| `packages/artifact-kernel-wasm-presentation` | `@opengeni/artifact-kernel-wasm-presentation` | Lazy presentation WASM kernel distribution |
| `packages/artifact-kernel-wasm-spreadsheet` | `@opengeni/artifact-kernel-wasm-spreadsheet` | Lazy spreadsheet WASM kernel distribution |
| `packages/agent-proto` | `@opengeni/agent-proto` | Generated TypeScript side of the Connected Machine wire protocol |
| `packages/agent-host` | `@opengeni/agent-host` | Hosts the Connected Machine agent inside a desktop app: verified download, enrollment, supervision, and the system permissions screen control needs |
| `packages/sdk` | `@opengeni/sdk` | Framework-neutral API client, event streaming, and transport helpers |
| `packages/react` | `@opengeni/react` | React hooks and styled session, composer, artifact, and machine surfaces |
| `packages/react-native` | `@opengeni/react-native` | Native session timeline, composer, and attention renderers over the renderer-neutral `@opengeni/react` models, plus Expo adapters |
| `packages/desktop` | `@opengeni/desktop` | Electron kit for desktop apps: accounts, server windows, notifications, deep links, updates, and Connected Machine setup |
| `packages/observability` | `@opengeni/observability` | Structured logs, traces, metrics, and Prometheus exposition |
| `packages/deployment` | `@opengeni/deployment` | Typed deployment profiles, preflight, plans, and generated runtime artifacts |
| `packages/testing` | `@opengeni/testing` | Shared test services, fixtures, scripted models, and sandbox helpers; import the package's leaf exports so pure tests do not initialize unrelated services or schema graphs |

Database code is grouped by domain in `packages/db/src/<domain>/` (`sessions/`,
`sandbox/`, `machines/`, `connections/`, `workspaces/`, `subscriptions/`, ...).
A folder's `index.ts` lists what the package exports; anything else its modules
share stays internal. `packages/db/src/index.ts` only re-exports. Modules import
each other directly, never through an `index.ts`, and domain modules have no
import cycles (`packages/db/test/module-layout.test.ts`).

### 6.3 Examples

| Path | Package | Owns |
| --- | --- | --- |
| `examples/embedded-product` | `@opengeni/example-embedded-product` | Loopback-only Connect/Sites host reference; the host supplies production auth |
| `examples/chat-quickstart` | `@opengeni/example-chat-quickstart` | Backend-only chat example |
| `examples/northstar-support` | `@opengeni/example-northstar-support` | Standalone product reference (proxy, MCP, React, streams) |
| `examples/tool-server` | `@opengeni/example-tool-server` | Proxy `toolServer` reference |
| `examples/site-session-embed` | `@opengeni/example-site-session-embed` | Site SDK/React embed and sandbox preview reference |
| `examples/vue-conversation` | Standalone Bun consumer in `app` (own `bun.lock`) | Published-SDK Vue conversation behind the Bun session proxy; [recipe](../examples/vue-conversation/README.md) |

### 6.4 Rust agent and relay

`agent/` is the Cargo workspace for Connected Machine execution and the relay
edge. `agent/proto/opengeni_agent.proto` is the single wire source, generated to
Rust and `@opengeni/agent-proto` TypeScript types.

[`agent/vendor/async-nats`](../agent/vendor/async-nats/OPENGENI-PATCH.md) preserves
the pinned upstream transport with an atomic publication-receipt repair. It is
a path dependency outside the workspace member set; native CI runs its focused
transport tests on every supported host.

One agent independently connects multiple deployments/workspaces within shared
host containment. The relay carries terminal/desktop bytes, never durable session
or lease state. Producer registration selects a relay owner and returns a signed,
channel-bound route in the stream descriptor. Any ingress-selected replica can
authenticate and proxy one private WebSocket hop to that owner; the existing
registry remains the only pairing/replay/epoch state. No shared channel store or
ingress affinity is needed. The chart wires pod-IP advertisement and same-release
peer access. Install `latest` may serve baked binaries; pinned versions resolve
binaries/signatures from the immutable release archive.

Canonical: [`../agent/README.md`](../agent/README.md) and
[`connected-machines.md`](connected-machines.md).

### 6.5 Deployment, docs, scripts, and tests

- `deploy/helm/opengeni`: Helm services and integration resources.
- `deploy/terraform/`: cloud infrastructure roots; `deploy/stacks/`: external
  dependency wrappers.
- `deploy/terraform/azure-aks-capacity/`: additive AKS launch pools and adopted
  staging system-pool bounds. Production system-pool ownership stays in
  `deploy/terraform/azure/`; protected private-ops workflows own joint quota and
  placement admission. Never place the same pool in both Terraform states.
- `docs/`: topic docs and point-in-time records, indexed by [`README.md`](README.md).
- `docs-site/`: public Mintlify docs at docs.opengeni.ai, published from
  `main:/docs-site`; product-facing pages link to engineering docs in `docs/`.
- `scripts/`: development, static checks, release, deployment and operator utilities.
- `scripts/local-engines/`: the optional [engine service](../scripts/local-engines/README.md) that runs Cursor's and Claude Code's own software. Off by default; the chart's `localEngines` deploys it for Cursor accounts.
- `test/`: integration, end-to-end and live suites; package tests remain local.
- `docker/sandbox.Dockerfile`: stock headless sandbox;
  `docker/desktop.Dockerfile`: desktop/browser image.

---

## 7. Ownership boundaries

### 7.1 API adapters versus core domain behavior

`apps/api` owns HTTP: middleware, request/response translation, cookies/bearer
extraction, route composition, SSE, callbacks and API-side control adapters.
`@opengeni/core` owns access/domain/billing/admission behavior; routes share
rules with MCP, workers and embedded hosts.

Composer submission's shared command, `packages/core/src/application/composer-submit.ts`,
serves stock HTTP and in-process embedding hosts, owning validation, draft rotation,
event append, turn routing, receipt/replay behavior, and the response contract.
Send wins over the saved draft: create and composer submit carry the content
in the box and are never refused because the draft changed. The request's
expected draft revision is only the basis for clearing the draft after
acceptance, which happens only while the draft still holds what was sent, so a
newer draft from another of the person's devices stays. Draft saves publish a
content-free `workspace.drafts.changed` hint to the author's own workspace live
stream; idle composers re-read and follow it, and autosave lands on top of a
newer draft (latest typing wins). Web Send aligns file-only text with create,
freezes edits and preserves late voice transcripts
(`packages/react/src/hooks/use-voice-input.ts`, `packages/react/src/hooks/use-new-session-draft.ts`,
`packages/react/src/app/routes/sessions-index.tsx`).

Canonical: `apps/api/src/app.ts`, `apps/api/src/routes/`, and
`packages/core/src/`.

### 7.2 Worker orchestration versus runtime execution

`apps/worker` owns durable activity/workflow sequencing, turn claim/settlement,
recovery, capacity waits, scheduling and injected process dependencies.
`@opengeni/runtime` owns provider-neutral agents, model input/output,
tool execution, progressive disclosure and sandbox interfaces.

Embedding processes—not the Agents SDK—own global rejection/termination policy.
SDK background lifecycle work must settle owned promises, never detach rejecting
tasks or install `unhandledRejection` handlers exiting shared workers. Worker global
rejection listeners provide last-resort observation; Opengeni drains/checkpoints
before deliberate restarts.

Workers supply frozen authority and durable sinks. Runtime must not invent
tenancy/persistence authority from in-memory agent context.

Runtime code is grouped by what it does: `agent/` builds the agent and its
instructions, `runs/` prepares and streams a run, `tools/` admits, approves and
resolves tool calls, `mcp/` owns server connections and their errors,
`compaction/`, `repositories/` and `git/` are what they say, and
`sandbox-setup/` prepares a box for an agent. `packages/runtime/src/index.ts`
only exports, and the agent-loop-free leaf `sandbox/` never imports these folders.

Canonical: `apps/worker/src/workflows/`,
`apps/worker/src/activities/agent-turn/`, and `packages/runtime/src/`.

### 7.3 Persistence, events, files, and retrieval

`@opengeni/db` owns relational truth and tenant-scoped repositories.
`@opengeni/events` owns live NATS transport. `@opengeni/storage` owns retained
object bytes. `@opengeni/documents` owns parsing, indexing, and retrieval after
authority has selected eligible content.

Do not move durable event authority into NATS, large bytes into relational
conversation rows, or authorization into vector ranking.

### 7.4 Capabilities, connections, and MCP

Projects uses the shared catalog/reader; hosts can exclude `builtin:projects`.

Capabilities define integration/tool shapes. Connections bind credentials and
ownership. Session policy selects authorized tools.
MCP/Codemode execute tools; neither grants authority.

Agent-prepared API-key MCP setup uses the native Connect attempt lifecycle, not
a parallel credential store. `apps/api/src/prepared-mcp-actor.ts` fences the
exact causal owner and frozen/live permissions; the core
`prepared-mcp-connection.ts` helper probes before the atomic connection,
installation, and completion receipt. Missing keys use the protected inline
Connect form; existing credentials use the same lifecycle through the narrow
Codemode Connect route. Neither admits new tools to a frozen attempt.
See [prepared MCP setup](remote-mcp-credentials.md#agent-prepared-api-key-connections).

Omitted personal selections restore existing exact-owner grants; explicit empty
selections suppress restoration. Children inherit captured authority. Canonical:
`packages/core/src/domain/personal-connection-delegations.ts` and
[shared connection presentation](connection-presentation.md).

Capabilities detail pages list backend-authorized native accounts through
`apps/web/src/components/capabilities/catalog-connected-accounts.tsx`.
`packages/contracts/src/connection-account-label.ts` owns their shared identity
labels for the web picker and core MCP account bindings. Labels are presentation
only; exact connection references and accepted selections remain authority.
Settings opt into inactive rows through the owning-human `/connections/accounts`
inventory; execution pickers retain its active-only default. Shared accounts are
current-workspace scoped, while personal accounts use their existing same-owner,
same-organization authority across origin workspaces.

Connector permission management, including host-attached session MCP servers
(`/v1/workspaces/:workspaceId/session-mcp-tool-permissions`):
`packages/core/src/domain/connector-tool-permissions.ts`.
See [`session-mcp-servers.md`](session-mcp-servers.md).

[MCP recovery](mcp-operation-recovery.md) observes outcomes without mutation replay.

`@opengeni/tool-gateway` owns catalogs, validation, authorization, approvals, and
execution. Identity-derived paths/aliases represent
`{serverId, toolName}`, never authority. Historical hashes require current
authorization. Catalog building never fails a turn over one tool: repeated
identities keep the first, a taken model name leaves the later tool out,
colliding paths get identity-suffixed paths, and invalid definitions are
skipped, each with a structured `tool_catalog_degraded` warning. Runtime MCP
listing also collapses repeated tool names per server.
Event metadata preserves identity and approvals. Local tools use the
final combined attempt environment. Agent Codemode paths are
`[namespace, tool]` with the same readable server namespace as model wire names
([MCP surfaces](mcp-surfaces.md#tool-names-the-name-to-call-and-the-name-to-ask-by));
the workspace gateway behind Sites keeps `[serverId, tool]`. Codemode clients
resolve reference names with `resolveCatalogTool` (`@opengeni/codemode`), and
the native client mirrors it. A definition's in-process `discloses` hook names
tools a model call makes available (a Skill's `tools:`); the lazy transport
freezes them on the call like an entry tool's companions.
A renamed first-party tool keeps its former name as a hidden alias that every
name resolver accepts and no listing shows (the `site_*` tools are now
`app_*`); see [MCP surfaces](mcp-surfaces.md#tool-names-the-name-to-call-and-the-name-to-ask-by).
User-facing copy calls Sites "apps" and integrations "connected tools"; code
identifiers, routes, tables and SDK names keep `site`.

First-party contract projection, opacity checks, omission preservation:
`apps/api/src/mcp/contract-input.ts`. Union diagnostics:
`packages/tool-gateway/src/input-issues.ts`; [MCP surfaces](mcp-surfaces.md).

Managed-client delivery: `packages/runtime/src/sandbox/codemode-client.ts`.
Mid-turn home repair fences client-only preparation to the exact replacement
lease/provider before publishing handles/cache; failures publish neither.
Preparation is singleflight per epoch; unchanged identities and Connected Machines
skip it. No hooks replay, provider creation, or manifest changes.
Wiring: `apps/worker/src/sandbox-routing/` and
`apps/worker/src/activities/agent-turn/sandbox-runtime.ts`.

Bundled shell tools: every placement's shell has `rg` and `jq` pinned by
SHA-256 in `packages/runtime/src/sandbox/shell-tools-manifest.ts` (licence
notices beside it): official release builds, except the Linux jq, a static musl
build of the official jq source that `scripts/build-static-jq.sh` reproduces
and `agent/vendor/jq/` holds, because jq's own Linux builds link glibc. Their
directory is appended to the end of PATH, so a system copy always wins, and
nothing is downloaded when a command runs. The machine agent embeds
its own target's build (`agent/crates/opengeni-agent/src/shell_tools.rs`) and
extends each command's PATH, covering compute sandboxes, selfhosted task
containers, Connected Machines and run_on targets. For other managed backends
the worker carries per-architecture Linux bundles and the `shell-tools` setup
hook installs one beside the Codemode client (signed download, else the
provider's file API; skipped when the image has both tools, and for a day
after a box could not install them), at
`/workspace/.opengeni/shell-tools/rg-<version>-jq-<version>`. The hook and the
PATH line ride with the managed Codemode client, so an agent without Codemode
on those backends keeps only the image's own tools. Image and release
builds get the bytes from `scripts/fetch-shell-tools.ts`.

Codemode adds attempt scope, active-attempt fencing, a durable operation journal,
sandbox delivery and recovery. Programmatic review uses a linked durable action
request and `waiting_for_approval`; the original attempt/catalog foreign key
never changes. A separate execution claim binds an approved continuation to the
current attempt of the same turn and compatible tool/account semantics.
`packages/db/src/codemode-approvals.ts` owns that transition, and the existing
human-decision transaction supplies the durable workflow wake. Waiting releases
capacity and yields at the SDK tool boundary; it is not an open SDK call or a
JavaScript stack checkpoint. Preflight finishes before the execution-start
marker; a pre-creation `codemode_catalog_stale` allows one safe client refresh,
never a retry of an existing or ambiguous operation. Submission conflicts never
reconcile to an existing row; ambiguous failures adopt one only after exact
scope, catalog, identity and argument comparison. Recovery never replays the
tool ([run lifecycle](run-lifecycle.md#codemode-recovery)). The current-human
gateway rebuilds live authority per request. Known-tool HTTP requests use the
additive `tools/resolve` and `tools/invoke` adapters in
`apps/api/src/workspace-tool-target.ts`: select one authorized registry/account
route before provider construction, then use the shared gateway's schema,
preflight, policy and execution pipeline. Cold calls use the current definition;
optional full-entry definition pins reject drift before approval consumption.
The pin is not authority and requires no shared cache or previous discovery.
Version-2 approvals bind executable effect and Site context, not the public
approval display field, and share the permanent operation tombstone namespace
with v1. One per-request live fence (`workspace-tool-target-fence.ts`) covers
the caller, exact pinned Site, selected route and live action policy; each
physical provider request evaluates it once after awaited native credential
authorization, reading only the selected rows (a pinned Site once, as the
caller may see it) in bounded transactions that start no further part after the
evaluation's deadline and then roll back.
Legacy HTTP calls may rebuild only the
target identity's connector when their complete catalog digest has a
content-free per-process attestation for the same caller scope and the live
entry is identical; otherwise they prepare the complete catalog
([MCP surfaces](mcp-surfaces.md)). Native connection-backed providers
use the same account-qualified identities as agent catalogs. Shared projection
lives in `packages/core/src/domain/mcp-account-routes.ts`; services see workspace
accounts only, and human transports may see their own eligible accounts.
Browsers use
`client.tools.forWorkspace(...)`; opaque-origin Sites use the parent-held
`@opengeni/sdk/site` MessagePort adapter with no bearer or workspace context.
A Site version's retained tool identities are only a maximum allowlist: the
parent intersects them with the viewer's live gateway, the API revalidates every
call, and live approval still applies. Agent-authored versions may retain any
identity in their exact attempt catalog. Ports are revoked on document
navigation or replacement.

Modern Site clients negotiate targeted calls with the host. Old bundled Site
clients receive a bounded requested-identity manifest, whose retained entry
pins translate their legacy calls without whole-workspace provider discovery.
Local preview remains frozen-attempt Codemode, not current-human authority.
Explicit catalog/declarations discovery and OAuth remain separate paths.

HTML-only Sites and inline chat previews share the SDK bridge and renderer.
The framework-free bridge host (`packages/sdk/src/site-bridge-host.ts`) is
shared by the console frame and the published-Sites gateway shell
(`apps/site-gateway`); hosts inject tool transport, viewer and sign-in.
See [embedding authority internals](embedding-authority-internals.md#inline-html-and-chat-previews)
for loading, versioning, visualization assets, and retained images.

Multiple SDK clients in the same document retain independent ports; connecting
one must not cancel another. Workspace SDK requests have no endpoint allowlist:
the host binds routing; API handlers authorize. Published calls use viewer auth;
previews retain the Codemode permission ceiling and cancellable streaming.
Build/edit shortcuts send user prompts without authority overrides.
Archived Sites receive no bridge.
Every immutable version retains its causal session/turn/attempt provenance.
List projections omit those source identifiers, and artifact detail exposes a
source-session link only when the current viewer can read that session; private
session relationships otherwise remain redacted.
Provider construction is permission-filtered and resource-filtered before any
connection or `tools/list` traffic.

Current-human approval capabilities bind a private provider-authority digest in
addition to the public catalog identity and arguments. Integration revision,
instance, or connection changes therefore invalidate older approvals without
changing the public catalog. Connection-backed approval issuance uses a
credential preflight mode that never refreshes tokens or records provider usage;
an approval-required provider adapter without that seam is omitted from the
current-human catalog until it can fail safely before capability issuance. A
pre-execution reapproval may replace an unconsumed capability, but consumption
retains a hash-only operation tombstone permanently: an ambiguous provider
outcome cannot reapprove and replay the same operation id. Live issuance and
expiry queries use a subject-scoped partial index that excludes those permanent
tombstones, so replay evidence does not make later approvals progressively more
expensive.

External MCP clients may use the opt-in OAuth authorization server. Its public
metadata and dynamic registration lead to an authorization-code flow with
mandatory PKCE S256, one exact RFC 8707 workspace MCP resource, issuer-bound
redirects, opaque short-lived access tokens, and rotating refresh tokens.
Consent freezes the current human's permissions and tool identities; every MCP
request intersects that snapshot with live workspace authority and the current
gateway catalog. OAuth persistence accepts the same 4,096-entry ceiling as the
canonical gateway catalog. Reuse of a rotated refresh-token generation revokes
every refresh and access token in that family. OAuth bearer tokens are never
accepted as REST credentials. Because MCP currently has no server-verifiable one-shot
human approval capability, the MCP projection omits entries classified for
human approval and rejects direct calls to their projected names; those entries
remain available through the current-human HTTP/SDK approval path and the Site
direct-call path.

Provider adapters may narrow destinations, credentials, and retries, never
weaken shared connection, approval, idempotency, or audit boundaries.

Jira and Confluence use the hosted Atlassian MCP connector. The retired native
Atlassian API adapter retains disconnect and historical source/document records,
but admits no new connection, source configuration, credential delegation, or
source-fetch execution. Scheduled admission and attempt-bound source fetching
both enforce that retirement, including existing schedules and accepted work.
Google Drive uses one personal connection to Google's official MCP endpoint, with
reviewed API extensions for file updates, moves/deletion, sharing, and change-feed
checkpoints. Both surfaces use the same frozen connection authority and approval
policy. `packages/runtime/src/drive-mcp.ts` composes the remote server with these
extensions; `packages/db/src/connection-token-resolver.ts` confines credential reuse
to exact Drive API routes. Native Drive source setup, publishing, and source-task
execution are retired; account removal, imported documents, and history remain.
Recurring work uses ordinary agent schedules. The remote provider stays disabled
until the operator enables its preview/verification gate. See [Google Drive](google-drive.md).
See [`integrations-design.md`](integrations-design.md).

The attempt-frozen Allow/Ask/Block policy and `connector_action_requests` apply
to model and Codemode execution. Human HTTP/SDK and workspace MCP calls use
`requireApproval`; provider handling may retain caller operation IDs. Sites
approve each call after active-Site and version-allowlist checks. Older versions
expose their declared tools under current viewer permissions. These paths create
no attempt-owned connector rows or duplicate exactly-once journal.

GitHub binding preserves signed-state/owner checks for selected or newly installed
Apps. Independent write/review/merge policies use DB rows and accepted snapshots.
Canonical: `packages/core/src/domain/github-action-policies.ts`,
`apps/api/src/routes/github.ts`, and
`apps/web/src/components/capabilities/use-github-integration.tsx`.

Repositories mounted as the person (Your GitHub) reach GitHub through the API:
Git through the personal smart-HTTP broker, and `gh` through the personal
GitHub gateway, which adds the person's token per request and maps each REST or
GraphQL request (and each push that deletes or rewrites a ref) to the same
`github_personal` action policy, recording asks in `connector_action_requests`.
In managed sandboxes `gh` reaches the gateway through a wrapper; on Connected
Machines whose agent advertises `github_gateway_proxy`, through a proxy the
agent runs for each command (`ExecRequest.github_gateway`), with the
per-command pass the worker and `run_on` mint. Canonical:
`apps/api/src/routes/personal-github-git-broker.ts`,
`apps/api/src/routes/personal-github-gateway.ts`,
`apps/api/src/integrations/github-gateway-requests.ts`, the `gh` wrapper in
`packages/runtime/src/git/gh-gateway.ts`, `packages/core/src/git-credentials/` and
`agent/crates/opengeni-agent-platform/src/github_gateway.rs`; see
[`personal-github.md`](personal-github.md).

Canonical: [`capabilities.md`](capabilities.md),
[`integrations-design.md`](integrations-design.md),
[`mcp-surfaces.md`](mcp-surfaces.md), and [`credentials.md`](credentials.md).

MCP OAuth redirects carry a short signed reference to encrypted, time-limited
Postgres state under workspace RLS, then check the one-use nonce.
Gmail retains its personal MCP identity/scopes with a reviewed REST bridge.
OAuth: `apps/api/src/integrations/oauth-profiles.ts`/`oauth-client.ts`;
operations/scopes: `packages/runtime/src/gmail-rest-mcp.ts`/`gmail-rest-tools.ts`;
transactional bytes: `apps/worker/src/activities/gmail-files.ts`.
See [Gmail](gmail.md) and [setup](capabilities.md#gmail-mcp-bridge).

### 7.5 Artifacts, browser control, and managed computer sessions

Editable artifacts use `@opengeni/artifact-tool` and durable collaboration.
Attempt-scoped `BrowserSession`/`ComputerSession` tools use
`@opengeni/interaction` and `@opengeni/browserd` on the selected sandbox or
machine. Bounded reads/stills authenticate session/controller/target. SDK/viewer retain
full observations; Code Mode receives local image handles. Human computer control
requires consent. Computer frames bind screenshot digest to controller/session/target;
runtime, API and SDK independently verify. The browser extension only attaches;
Lightpanda is semantic-only.

Completed browser downloads use the same bounded-transfer pattern as recordings:
browserd's download store joins in-flight exports by operation, retains completed
receipts in SQLite, and keeps uploading when a request stops waiting. The save
route opts into 202 upload progress with `respondAsync=true`; the SDK repeats the
same operation until it gets the existing materialized-file receipt. Callers
without that query keep the final-only response; the route follows both legs in
45-second steps for them, holding the browser channel lease for the whole save.
With `respondAsync=true`, `waitMs` (at most 90 seconds) bounds how long one
request waits across both legs. With `joinRunning=true` as well, a save of the same
request (browser session, download, destination, overwrite and actor) still
running under another operation id is followed instead of starting a second one,
and the responses name that operation. The `browser_download_save` tool uses
that: it follows the save for up to 150 seconds in steps whose `waitMs` fits the
time left, starts no step with less than 20 seconds to spare, then returns the
save's progress with a message saying that calling again with the same arguments
joins it, as `sandbox_file_publish` does. The import job commits the file into
the destination itself and leaves a receipt, so followers only read it, and the
reconciler settles an import nobody reads from the same receipt. Workspace import still verifies size and SHA-256,
replays an already-matching destination, and only replaces a differing file on
the first authorized dispatch. The import runs as a transfer job in the sandbox
that fails only when it stops moving, with no fixed total time.

Managed Chromium serializes viewport actions with other actions on the same
tab. A viewer can opt into fitting its panel; this cannot replace a tab's
explicit viewport, and only viewer-fitted sizes carry to new tabs. The console
only scales its frames and does not request a fit.

`packages/browserd/src/page-protection.ts` owns the shared protected-field
policy for DOM reads, editable-value confirmation and accessibility reads.
Chromium DOM snapshots find protected nodes in child documents and flattened
shadow roots; out-of-process frames are read through their own sessions.
Snapshots stay inside the controller. Only standard markup protects a field
(`type=password`, the password, one-time-code and `cc-*` autocomplete tokens,
`type=hidden` and explicit private attributes); it stays present, labelled and
fillable while its value is left out. Nothing is guessed from names or labels,
no value is remembered, and a failed snapshot reads the page without marks
rather than withholding output. Screenshots, live frames, recordings and
clipboard copies are never refused (docs/secrets.md, "Agent-visible content").
Attached Chrome admits the read-only snapshot through the matching extension
method allowlist. The extension still advertises its former privacy capability
in its handshake, so older agents keep accepting it; newer agents no longer
require it.

Computer cursor badges carry the source chat's display title and a bounded PNG
of its existing sidebar avatar. The API resolves image access as the caller and
sends pixels, never a signed storage URL, through the internal controller-create
request (including recovery). Missing avatars fall back to initials or the name.
Display metadata never replaces the private CUA session key. All desktop
platforms use the same source-pinned supervised CUA worker; the published SDK
provides only its local transport.
Identity is captured when a controller opens or recovers. Avatar work has a
750 ms cosmetic deadline and falls back to the name. GNOME keeps its existing
single-cursor/no-hover behavior; avatars require helper v11 there.

Connected-machine tool failures preserve the API's closed failure details and
opaque request references at the model boundary. The MCP error renderer retains
`outcomeUnknown` and discourages automatic action retries; uncertain execution
still throws from the interaction executor and never becomes a successful result.

Page-command deadlines preserve a definite `tab_not_responding` diagnosis through
browserd and the API with reload/close guidance, without replacing a live browser.
A crashed renderer likewise reaches clients as a definite `tab_crashed`
diagnosis with open-a-new-tab guidance, not as a retryable outage.
Pre-input failures are definite; already-sent input retains uncertain effects and
must not replay. Other tabs keep their independent authority and queues.

Live browser frame sampling treats page-command timeouts as temporary: a busy
renderer resumes the same subscription when it answers again. Sampling remains
outside the action queue and preserves capture serialization. Lost targets,
connections and repeated non-timeout capture failures still fail the subscription
and reach the viewer through the stream's existing terminal error path.

An attached tab's debugger disconnect ends only that attachment's commands and
controls. Recovery can attach the same surviving tab again; when it still shows
the same document (same main-frame frame and loader ids), it keeps its target,
document, frame and element authority, so an observation made before the
disconnect still holds, and otherwise it gets fresh fences. Another extension
adding a frame (a password manager's inline menu) ends Chrome's debugging of a
tab without changing its page. Explicit cancellation and uncertain effects
require profile reconnection. Chrome and unrelated tabs remain intact, and
mutations are never replayed. Partially dispatched input remains outcome unknown;
queued input, DOM changes, navigation and emulation cannot cross into a replacement
attachment. See [Connected Machines](connected-machines.md).

Attached profile labels update through optional native-bridge inventory metadata.
A rename preserves the ready native connection and its generation; it must not
retire active browser/computer sessions or fence pending commands.

Browser tab open/close keeps each physical outcome available to its caller.
An older response or follow-up observation cannot replace a later selection.
Once all pending selections settle, superseded tab mutations reconcile fresh
inventory without replacing the selected page's admitted observation.

When `browser_open` reuses an active session and needs a new URL, it requests
tab creation with the owned inventory instead of collecting and discarding a
page observation. The same control authority and session/controller fences
apply; unsupported controllers refuse without replay. Default SDK tab opening
and `browser_tabs` open/select retain their page observations.

ComputerSession attachments use canonical frame streams, including relay kind 4,
for screens and windows. The viewer paints those exact authenticated pixels and
uses the painted frame ID, target generation and geometry for human `/actions`;
it never labels a separate native capture as authority for RFB pixels. Attachment
`inputAllowed` reflects the issuing source decision and human sandbox policy,
while every action independently reauthorizes the live source and enforces that
policy. Native pointer and keyboard availability remain independent; agent tools
retain their separate session-control authority. Older frame responses may omit
the viewer posture without changing canonical action authorization.

App-only viewers read `/computer-sessions/:id/input-posture` without starting
native actions, frame streams or view grants. Mutations require explicit permission
for the current resource and controller generation. Pending, unavailable, denied
or stale posture remains view-only; Refresh performs a fresh bounded read.
The evaluator includes current source control, human sandbox policy and physical
machine screen-control consent. Each action still rechecks its live authority.

The API never mints an RFB input grant for this default path. Older strict-key
controllers keep their upstream view bearer inside an encrypted frame proxy.
Transitional direct RFB compatibility still requires an exact screen/generation
scope; session view tokens remain pixel-only, and controller packet parsing denies
ungranted input, clipboard, power and display changes. Default frame/action
convergence does not complete the legacy desktop-seat and producer migration.

Connected Machine canaries [embed matching helpers](../scripts/bake-agent.sh).
Only the agent is baked; the install API refuses partial baked targets and
answers 404 for a baked target's standalone helpers. Embedded helpers precede
adjacent downloads. See [distribution](deployment.md#agent-binary-distribution).

Managed download tools use the existing explicit workspace-save API; bytes stay controller-private until saved.

Linux managed-browser cleanup and recovery share exact profile/executable and
process-birth checks in [`linux-process-identity.ts`](../packages/browserd/src/linux-process-identity.ts).
Every process browserd leaves running beyond a single call (a managed browser,
desktop helpers, Lightpanda) carries a controller-renewed lease and a guard in
its own process scope that stops it once no controller holds or adopts it
([`process-lease.ts`](../packages/browserd/src/process-lease.ts)).

On a person's Linux machine, managed Chromium runs in its own network namespace
bridged to the host by pasta ([`browser-network-isolation.ts`](../packages/browserd/src/browser-network-isolation.ts)),
so host interface churn (container veths, bridges, VPNs) cannot fire Chromium's
network-change handling and abort requests in flight. The browser keeps the
person's UID and the spawned PID; host loopback servers, the DevTools port and
DNS stay reachable. Loopback keeps both address families, so a server listening
only on `127.0.0.1` or only on `::1` stays reachable through `localhost`, as on
the shared network. A launch probe uses the namespace only when the pasta found
forwards each host loopback listener on its own family and never on the other
one; Chrome then starts once the namespace's IPv6 addresses have settled.
Where pasta fails that probe, or pasta or user namespaces are unavailable, it
launches on the shared network and `browser_open` says so in one line. Managed
sandbox VMs turn it off (`OPENGENI_BROWSERD_NETWORK_ISOLATION=off`).

Stock pasta fails that probe, and most machines have none, so the Linux agent
ships its own: a static build of a pinned passt release plus the patches in
[`agent/vendor/pasta`](../agent/vendor/pasta/README.md), which forward each
port only on the host's families, keep an idle instance at about 4 MB, and
scan for host listeners with sock_diag rather than `/proc/net/tcp`.
[`build-static-pasta.sh`](../scripts/build-static-pasta.sh) rebuilds it
byte for byte. The agent embeds it with the interaction runtime for x86_64 and
aarch64 Linux, writes it out beside browserd and passes it as
`OPENGENI_BROWSERD_PASTA_BINARY`; browserd prefers it over a system pasta.
The sandbox and desktop images don't carry it: a sandbox VM's network already
belongs to its own browsers.

Explicit managed Chromium working-directory recovery uses the internal
[`working-runtime-journal.ts`](../packages/browserd/src/working-runtime-journal.ts)
launch/suspension/retirement receipt. Exact directory, controller, token, placement and
process proof gates recovery; unknown launch outcomes cannot dispatch again.
Graceful supervisor shutdown records suspension only for a completed, owned,
directory-recoverable browser and confirms it after process cleanup. Recovery
retains that profile and binding without replaying uncertain inputs. Explicit
end/capture, unconfirmed process shutdown, and older retirement receipts do not authorize recovery.
Cleanup retains its exact holder and directory until retirement and journal
closure settle. See [`packages/browserd`](../packages/browserd/README.md).

A working directory that was copied or restored (new directory identity, same
bytes) is refused by that recovery and continues only through explicit
adoption ([`working-copy-adoption.ts`](../packages/browserd/src/working-copy-adoption.ts)),
Linux controllers only. Inspection reports the exact-byte manifest digest and
the few controller-owned derived entries it leaves out; freshness stays unknown.
Adoption under the browser's current control authority writes an intent record
before any effect, copies through held directory descriptors without following
links, refuses unless both copy and original still hold the approved digest,
appends an adopt receipt naming the staged profile's own identity, then makes
two journaled renames (original to a preserved name, staged copy into place).
Only the approving authority carries a stopped adoption forward, by retrying
the same operation or launching under that authority; inspection and status
never settle anything, and a request under another authority changes nothing.
Before the original moves, any doubt fails the adoption with the original live.
After that, every step first proves the original is still at its preserved
name with the approved identity and bytes and the staged copy is unchanged; any
doubt is a collision that keeps every copy and blocks launches. The supported
way out of a collision, or of an adoption nobody wants finished, is a revert
under the browser's current authority: it is journaled, puts the original back
at its live path, keeps the staged copy, and a retry finishes one that stopped
part way. Adoption, revert, launch and end each hold one per-browser directory
lock for their whole transition, across controllers, so only one of them acts
on the directory at a time. Nothing is deleted automatically, and an adopted
copy never falls back to an older checkpoint.

Undispatched creates settle under the operation lock; dispatched bindings survive for reconciliation.

Typing batches: [React](../packages/react/README.md).

Native macOS operations drain Cocoa pools and clear pending capture starts;
desktop discovery is independent of semantic inspection.

`ComputerBackend` supplies desktop operations behind the shared `ComputerDriver`.
[CUA](../packages/browserd/CUA-PILOT.md) is the default for macOS and explicitly
selected isolated Linux desktops. Linux host desktops and Windows retain the
native default; explicit backend configuration is retained.

Native framed Desktop input negotiates `pointerClickContinuation`. A supported
viewer sends its first click immediately; the real second human click may be
submitted while the first HTTP receipt is pending. `clickCount: 2` delivers only
one second pair and references `continuationOfOperationId`. The controller's
target queue requires that exact first click's terminal completed receipt, with
the same actor, source generation and target generation. Native state also
requires its confirmed operation, button, point and capture geometry, and
consumes that proof once. Older helpers and CUA reject continuation before input.
Each action still uses its exact painted frame and live target geometry. Canvas
resize or relocation ends continuation recognition. A completed click can retain
its original bounded metadata and already-captured newer matching frames; those
extra frames authorize only `clickCount: 2`, never ordinary input or observation.
Original deadlines remain. Fresh frames cannot replace a failed or unknown first
delivery. Other mutations and intervening invalidation discard the proof. Later
viewer input waits for both click receipts. Linux serializes physical pointer,
keyboard, focus, activating launch and clipboard copy/paste on its exact seat;
ordinary background AT-SPI actions stay independent. Their exact native
invocations revoke click proof throughout admission, completion and cancellation;
an overlapping first click cannot restore it, even with a newly captured frame.

Linux Window Focus activates the exact X11 client retained in its observation,
rechecking the original accessibility object, process and geometry before input.
An advertised, verified window manager receives one activation request with an
X-server timestamp; direct input focus is allowed only on a positively unmanaged
display. Success requires the same client to own active and input focus and remain
settled after observation. A refusal or uncertain settlement never forces a
second route. Window activation does not require a non-focusable AT-SPI frame to
accept element focus; child semantic Focus still uses its exact accessible node.
The physical-seat lock and mutation admission guard cover both paths.

Linux Window keyboard and clipboard copy/paste retain at most 64 immutable
observed window identities for 60 seconds across read-only refreshes. Semantic
refs and root activation keep their latest-observation rules. Retained identities
never replace live checks of the original accessible object, process, geometry
and active/input focus; no action implicitly activates or substitutes Screen.
All text/chord components in a physical batch are resolved before its first
input request, so known unsupported mappings remain definite zero-input failures.
Once any request may have escaped, failures retain an unknown outcome.

X11 text the layout cannot type is bound to spare keycodes (keycodes with no
keysym) for the rest of the session, never only for one batch. The server
cannot confirm that a receiving client has refreshed its keymap, so a binding
restored after the action returns could reach a busy application late and lose
or repeat characters. Each binding is recorded in a root-window property with an
owner window that lives exactly as long as the session's own X connection. A
claimed spare is never rebound to another glyph; sessions that bind the same
glyph share it. When the last session using a spare closes, its keycode is
restored after a short grace period, and a session start restores the bindings
of owners that have gone away (a crashed process). Named function keys the layout
lacks (F13 to F24) use the same bindings.

When a batch needs more distinct glyphs than spare keycodes remain, it is refused
before its first key. The computer driver then pastes ordinary single-line text
through a CLIPBOARD owner of the helper's own: once a client of the focused
window has read the text (clipboard-manager reads do not count), the previous
clipboard text is put back, or the clipboard is emptied again if it was empty.
It cannot be put back when it held something other than text, was too large to
read whole, or the target did not read the paste within three seconds; the pasted
text then stays. A copy the person makes meanwhile is kept. Text with secret
references is never pasted: it is refused with a message that names neither the
character nor the clipboard.

Window pointer preflight follows the mapped point through the X11 tree and
requires the original client window and the same XRes resource owner, including
embedded children. Covered or unprovable points are refused before XTEST input.
A verified event-delivery boundary, identity button mappings and a provable
input route without foreign grabs are also required. Ordinary managed windows
without that boundary are unsupported and never fall back automatically to Screen.
A scoped server guard spans native preflight, delivery and postchecks, excluding
ordinary client focus/topology changes. This does not exclude hardware input or
impervious XTEST clients; failed postchecks remain uncertain and are never replayed.

Capability negotiation advertises only `manual` and `on-verify` recording.
Historical `ComputerUse`, `on-turn`, and `computer_screenshot` contract shapes
remain parseable for old events, SDK clients, and retained evidence, but they do
not register a runnable legacy computer tool.

Sites retain immutable HTML, optional source, tool allowlists and rollback,
separately from Documents/editable artifacts. Agents publish signed-upload IDs,
without hashes/sizes. Source JSON allows 64 MiB; HTML follows storage limits.
Retrieval yields download URLs; the opaque-origin srcDoc viewer/bridge also
serves session docks, filtered before pagination by version `sourceSessionId`.
A version may also carry the files of a split build (`asset_manifest`:
content-addressed objects per workspace plus a random per-version token); its
HTML gets a `<base href>` for that version's folder, served immutable by the
gateway (`/_og/a/...`) and, for the console frame, by the API
(`/v1/app-assets/...`), with the token as the capability since app frames send
no credentials ([published-sites.md](published-sites.md#multi-file-apps)).

Site Data gives each published Site persistent JSON collections and files
(Postgres `site_data_*` tables behind the backend-neutral `SiteDataStore`,
bytes in object storage). Data belongs to the Site, not a version; collection
access modes are enforced only in the API, Site frames reach it through the
existing Site HTTP channel with host-pinned `current` routes only and always
with viewer reach, and managers see it in the Site page's Data tab. See [`site-data.md`](site-data.md).
App data changes (records added, changed or removed; Site SQL writes) are
`app.*` facts in `workspace_activity_events`, written only while a "This
workspace" source or a workspace webhook listens, so automations and webhooks
react to them with the usual chain limit (`packages/db/src/app-activity-events.ts`).

App data syncs fill Site Data from a connected tool without a model run. A
sync is a scheduled task with action `app_sync`: the worker's dispatch records
the run and queues it (`app_sync_queue`), and an executor loop in every API
replica calls the tool through the workspace tool gateway as the owner or each
opted-in person and writes through the Site Data write path (or the Site SQL
service for a table target). Claims carry a lease token that every renewal and
settle checks; `app_sync_keys` records the keys a sync wrote for
`removeMissing`. Apps ask the platform host to confirm personal opt-ins
(bridge `syncs.optIn`). See [`app-sync.md`](app-sync.md).

App webhooks let other services post JSON into one shared collection of an
app (`app_webhooks`, public `POST /v1/webhooks/apps/:workspaceId/:webhookId`,
bearer secret or HMAC signature), written through the Site Data write path as
`webhook:<id>` while the person who saved it still manages the app, so the
normal change events fire. `site.notify` (inbox notifications from an app
page) is routed but not enabled yet: its trigger calls an owner definer that
writes chat-less inbox items and native push once a follow-up migration grants
the runtime EXECUTE on it. See
[`app-webhooks.md`](app-webhooks.md).

Site SQL is the optional per-Site database next to it: one SQLite-backed
Durable Object per Site in the Sites gateway Worker, stored in Cloudflare's EU
jurisdiction (older databases move there on first use), reached only by the API
through a signed internal gateway route. Postgres keeps the definitions
(settings, migrations and named queries) so the database can be rebuilt; Site
pages run only named queries with `:viewer` bound by the API. See
[`site-data.md`](site-data.md#site-sql-optional-cloudflare-storage). Self-hosted,
the gateway runs on workerd in the cluster with the databases on its volume
([`self-hosted-app-runtime.md`](self-hosted-app-runtime.md)).

App packages export an app's current version (HTML, source, built files and
server code) and data definitions (no data unless the author includes demo
data) as one file and install it into another
workspace as a new app, or upgrade an existing app in place (a dry-run plan,
then only what is new; destructive changes need explicit confirmation). Files
`app_export` stores for agents are recorded in `app_package_exports` and an
API pump deletes them after 24 hours. See [`app-packages.md`](app-packages.md).

Workspace/session discovery shares `/artifact-catalog` across Sites, editable
artifacts, generated images, and published files, preserving existing content
authority. File provenance stays separate from bytes; `kind:id` identifies list
entries. Browsing never executes Sites or wakes compute.
Source provenance batches canonical session-authorization facts within each
bounded projection window, retaining the same per-session host decisions. A
separate live visibility read follows those decisions, so revocation during a
host callback cannot expose the source ID. Both reads use the canonical scalar
helpers' set-based implementations; no authority is cached across requests.
Shared pins live in private discovery metadata, not content domains. The catalog
and its bounded publication branch apply pin-first keysets globally; pin writes
require publishing and target-domain read authority ([library](artifact-library.md)).

Published-file links use `Markdown.artifactHref`; `retained-file-preview.tsx`
previews media/PDF via authorized APIs; `sandbox:` opens the inspector.
Workspace-aware Markdown resolves UUID `artifact:` references through the SDK's
`resolveOpenGeniLinkTarget` before invoking the existing file/Site resolvers.
One authenticated `artifact-catalog/:id/resolve` read checks both domains with
their existing visibility rules and returns the kind; readable files retain
precedence on UUID collisions. The paginated catalog is not an ID lookup.
`artifact-link-scope.tsx` owns the React lookup lifecycle and retry; native hosts
use the same SDK helper. Explicit console paths and 32-hex editable references
remain synchronous and existing message text is never rewritten.
Stored-byte routes share `http/user-content.ts` ([`artifact-library.md`](artifact-library.md)).

Canonical: [`site-conversations.md`](site-conversations.md), [`artifact-engine.md`](artifact-engine.md),
[`artifact-collaboration.md`](artifact-collaboration.md), and
[`connected-machines.md`](connected-machines.md).

Site AI uses native sessions, not a second executor. Verified members own native
private sessions; published outsiders retain capped Site-service execution with
an immutable Site/viewer binding inherited by descendants. Core authorization
and restrictive RLS protect every native surface independently of the ordinary
discovery exclusion. The SDK's `site.ai.run/result` folds native events into
app-designed inline results without requiring chat UI. Source-stamped Site IDs
on model facts and debit ledger rows support aggregate Insights without private
conversation or viewer disclosure; Usage retains limits, not Site analytics.

### 7.6 SDK, React, web, and embedding

`@opengeni/sdk` owns client contracts; `@opengeni/react` owns hooks/UI.
`apps/web` consumes them, never owns hidden domain semantics.

React root stays optional-peer-free; workbench subpaths register peer loaders
(`packages/react/src/lib/workbench-peers.ts`, `scripts/react-root-package-contract.test.ts`).

`ConnectPanel`/`ConnectionDiscovery`/`McpConnectionCard` share console/embed
connection inventory/OAuth setup. Presentation filters never authorize
acquisition. Session-targeted setup preserves exact personal consent/tool
selection; connection-only setup never mutates sessions.
Mechanics: [shared connection presentation](connection-presentation.md).

`SessionConversation` includes feed/queue/actions, durable composer, model policy,
tool approvals/attachments/human-input forms/history; `ChatComposer` is input-only. Sites supply Site-bound
clients. Foreground/background share tokens; light embeds set iframe
`data-og-theme="light"`.

Computer offers stay client-owned: `SessionConversation.computerConnection`
renders the existing `ThisComputerCard` using the embedding product's desktop
host or download/connect flow, with no terminal-command fallback. The console
uses the same host connection and its platform downloads; the desktop kit's
`computer-link.ts` completes an account-exact, workspace-authorized, locally
confirmed handoff through existing PKCE and `ThisComputer.connect`. The agent's
offer/event contract is unchanged. See [embedding](embedding.md#computer-connection-offers)
and [desktop app](design/desktop-app.md#deep-links).

Desktop setup preserves existing standalone agents as service-backed runners.
`packages/agent-host/src/this-computer.ts` never removes their service, bundle,
symlink or privacy grants, and never starts them as desktop children. Explicit
signed-in setup reuses their live-reloaded connection store; native
`service status --json` is the versioned read-only lifecycle seam. Pause/resume
persists in the service manager across logins. Quitting the desktop leaves the
service alone. A status read adopts an existing agent already registered to the
open workspace once the server lists it, so a computer set up from the web shows
computer use on in the app without any action. Permission status comes from the current account's Machines
view, preserving the service's own macOS responsible-process identity. New
app-hosted installations retain the existing child-supervision model. That
Machines view is also the server's word on the enrollment: when it answers
without it (the machine was removed there), the status is `not_connected` with
`errorCode: "removed"` (shown as computer use off) and turning it on enrolls
afresh with a new token instead of reusing the stale local connection; a read that fails (network,
sign-in, server error) is reported as such and never taken as removal.
While it is on but not yet usable (`reconnecting`), the status says what it
waits for (`waitingOn`: the agent starting, another agent copy, the server
seeing it online, a sign-in the server turned down, or a move into the app),
read from the agent's service state and the authentication line under each
connection in `opengeni-agent connections`. `useThisComputer` marks such a
wait `stalled` after a minute, and the switch then shows that reason with
**Try again**, which restarts an agent that is already running (when only
asking the server failed, `serverUnread`, it asks again instead). A connection
the agent has stopped retrying (`Reconnect required`) is
`errorCode: "reconnect_required"` at once, and turning on enrolls it again.
When the refused connection was made in another workspace and this one uses
it (`alsoIn`) while the server still lists it there, turning on enrolls it
again in the workspace where it was made (a personal computer has one live
connection on a server) and lets this workspace, and every other one that used
it, use the new connection. A computer removed where it was made is never
enrolled there again: it is set up in this workspace instead, as it is when
that workspace no longer allows it. A listing that can't be read asks to try
again, and a grant refused here after enrolling there is reported as such.
`summary()` reports such a connection as `needsReconnect`, and the menu bar
says the computer needs reconnecting, with **Reconnect This Computer…**
opening the app, instead of "connecting…".

`useSessionConversation` owns that same feed, queue and composer independently
of presentation. `SessionConversationView` consumes the controller without
opening another stream or maintaining a second draft. Hosts with persistent
panels mount the hook above layout switches and keep call-bearing views mounted
while a live voice call is in progress. Host context/notifications use native
composer hooks, never a replacement Send/Steer validator. Observer failures do
not change accepted delivery. The lazy embedded voice entry reuses
`SessionRealtimeControl` and its catalog rather than owning another call flow.

Native `prepareModelContext` is opt-in. The foreground composer starts the
optional read only on fresh submission. The existing pending operation stores
the base input first, then the final input, never a callback. Both open and
closed chat delivery require confirmation of that saved record before sending
it. A restart uses whichever snapshot survived; Retry never samples again.

`OpenGeniChat` uses the reusable `useNewConversation`/`NewConversationView`
pair (`NewConversation` is the standalone assembled component), keeping the
controller above its view switch: from Send until creation settles it renders
the conversation with a `null` id and the controller's `pendingPrompt`, and the
same mounted conversation continues with the created id. The stock
controller owns a click's immutable request/idempotency key, uncertain retry,
scope fences, and unsent draft/file/policy handoff. `initialDraft` on the native
composer seeds local content without inventing its server revision. Host
creation adapters own only application admission/configuration and durable
application records. Live voice uses explicit empty `startMode: "realtime"`
creation and the existing voice-autostart control, never a synthetic first
message. The session proxy preserves browser retry keys unless the server
hook supplies its own; authority remains server-owned.

`conversationTimeline`/`SessionChrome`/`SessionCommands`/`ChatComposer`
share reconciliation/controls. Commands mount only in open activity drawers.
`SessionConnectionRequest` requires exact native identities, failing closed on
missing/ambiguous matches. Selection/grant helpers: `packages/react/src`.

Sites' virtual Skill file `package-versions.json` pins exact SDK/React/Codemode/CLI
versions: source-manifest defaults or canary `OPENGENI_SITE_PACKAGE_VERSIONS`;
no worker-directory writes.
`OPENGENI_LOCAL_SITE_PACKAGES` builds unreleased `/opt/opengeni/site-packages`
archives locally, never in deployed images.

Timeline history: `packages/react`. `use-session-events.ts` fences navigation by
session/client lifetime, independently of SSE reconnects; Web supplies events/session keys.
Every return to the live tip (first open, hidden-tab return, a wake that
`hooks/page-wake.ts` detects from a wall-clock jump or `online`/`resume`, and each
SDK reconnect through the opt-in `streamSessionEvents` `beforeReconnect`) reads the
durable head: at most 16 missed events replay over SSE; more catch up the
conversation in at most two pages and re-read the working turn's newest steps, or
load the newest window. A transient read failure retries (bounded attempts, each timed
out) before falling back to exact replay. SDK callers without `beforeReconnect` keep
exactly-once replay.
Overlap uses retained event identity; prepends may change partial-message row IDs.
`timeline-anchor.tsx` captures pre-mutation position; `message-timeline.tsx` corrects
residual browser-anchor movement without resuming tip-follow. Upward input loads
bounded older pages despite collapsed rows. Underfill preserves tails, offers
earlier navigation at limits, never auto-pages forward; Jump to latest restores
live tails. Provider-identity chunk normalization completes each message
once, in order, with `phase` (see `docs/run-lifecycle.md`).
Pre-transfer metadata planning caps batches at 256 events; full-payload pages default to 1 MiB.
Large and explicitly batched reads discover candidate IDs first and size only
the usable payload prefix plus its first overflow row. Their separate payload
read, count/byte decisions, and continuation semantics remain unchanged. The
recursive sizing step uses scoped keyed lookups, not repeated event-table scans;
this avoids sizing hundreds of large outputs for a page that can hold only a few.

Lazy rail/Find search retained user/completed-assistant text through the browser SDK,
excluding DOM/tools/reasoning/unfinished deltas. Rail providers preserve dialog state
across sessions and collapsed/mobile rails. Links carry query/event sequence/original
UTF-16 offset.
`useSessionEvents.jumpToSequence` loads cancellable, bounded target windows;
`MessageTimeline.searchTarget` owns disclosure/occurrence navigation.
Bounded browser batches/scan continuations keep counts provisional until traversal
ends. Labeled, bounded Markdown source excerpts prevent raw offsets selecting wrong rendered
occurrences. Closing Find removes highlights, preserves excerpt/reading position;
formatted restoration is explicit.

Web imports `@opengeni/sdk/browser`; operator backfills use
`@opengeni/sdk/document-authority`. Root/`core` retain compatibility.
Bundle tests keep non-web methods outside direct-session bundles.

Web lazily mounts questions, commands and attachments; text/repository chips stay
eager. Suspense preserves transcripts; `test/e2e/session-lazy-panels.browser.e2e.ts`
checks desktop/mobile chunks.

Products use server-side SDK proxies/optional React surfaces; in-process
embedding preserves boundaries.

For human browser and computer viewers the product's session proxy authenticates
the user as usual. Only attachment POSTs may carry its asserted, deployment-allowed
viewer origin. The browser opens the returned, scoped frame transport directly;
human actions still use the authenticated session proxy. This does not add an
origin to API CORS or change console attachments. See
[`product-integration.md`](product-integration.md#live-browser-and-computer-viewers).

`.agents/skills/opengeni-client` guides implementation only. Product backends
select end-user runtime Skills independently; never attach implementation guidance. See
[`product-integration.md`](product-integration.md).

Package READMEs and [embedding](embedding.md) document these surfaces.

---

## 8. Compute and sandbox model

Three compute shapes:

1. **Managed sandboxes:** provider-adapter provisioning and recovery.
2. **Connected Machines:** user/workspace/organization enrollment; Rust-agent addressing.
3. **No compute:** model and non-sandbox tools work; filesystem/process operations
   require target attachment.

Each backend has one registered capability descriptor and implementation.
Additions require contracts, runtime, SDK/deployment parity, tests, and map updates.

Managed sandboxes are grouped, lease-owned and lazily provisioned after session
creation. Leases track provider identity, epoch, holders, workspace mutation
generation, archive/recovery state and teardown authority. Active-target selection
never rewrites durable home policy.

Repository skill discovery skips definite path misses. A typed unreachable
Connected Machine (offline or control timeout) degrades that run's repository
index to an "unavailable" notice instead of blocking the model. A failure that
shows the workspace answered but one search path or skill folder was unusable
skips only that entry with a reason on every backend; box, route, fence,
transport, cancellation and unrecognized failures reach turn settlement; rotation resumes through the
durable lifecycle wake.

Immutable environment setup is lease-boundary single-flight: exact lease epoch,
provider instance and non-secret setup hash bind durable claim/revision/settlement
receipts. Siblings join/reuse via backed-off durable reads; after owner loss,
a deadline successor re-enters the box-local marker guard. Receipts exclude
per-turn credentials, repository authorization, Codemode tokens, cloud login,
attachments and generated media.

Sandbox Environments add versioned setup/checks to the deployment-owned base,
never replace it. Verified provider-native images optimize cold creation only,
without changing logical lease image, workspace archive, session snapshot or
credential authority.

Sandbox snapshots/provider-native checkpoints are recovery artifacts, not history.
Capture requires proof against unaccounted racing writers. Failed/unverifiable
captures are not empty successes; teardown must preserve the only recoverable workspace state.

Provider-deadline rotation fences mutations and preempts turns at its durable
lead-time request. Finalizers drain tool/credential writers before releasing
holders. Only the zero-holder reaper may adopt same-request in-flight capture,
publish the exact workspace generation, then terminate the provider. SDK stream
closure precedes rejected completion; EOF is not success. The worker awaits
completion and routes rejection through `sandbox_deadline_rotation` before
`turn.completed`.

BrowserSession/ComputerSession holders remain durable despite old heartbeats.
Before Modal expiry, checkpoint-capable managed browsers suspend through existing
encrypted profile authority. A private claim binds lease epoch, instance and
controller; no originating-user grant is borrowed. The existing reaper tick starts
bounded capture children on `-browser-checkpoint-v1`; ordinary draining starts
independently. Cleanup follows committed suspension; retries reuse its receipt.
Normal authorized resume restores the checkpoint. At physical expiry, unsupported
or unsaved controllers become `lost`; dispatched operations become `outcome_unknown`.
The bounded deadline batch includes interaction-held and draining leases.
Lease-free Connected Machine/device
transitions use owner-only FORCE-RLS inventory and canonically ordered workspace
fences before mutation visibility. Healthy interactions have no independent age
limit. Existing browser/computer control, including suspension, retains its provider across
image updates. Admission locks and checks provider identity; replacements and
capture/rotation bypasses are forbidden. New work enforces the deployment image.
See `docs/run-lifecycle.md` for rotation and capture ordering.

Background commands still running at turn end keep their attempt's renewable
Azure/GCP identity files. The finalizer writes a narrowed generation (in-box
compare-and-set, so a successor attempt's generation wins) and starts one
workflow per attempt on `-background-credentials-v1` (control worker). It
renews them on the exact leased box until no background command runs there,
then removes them ([credentials.md](credentials.md#cloud-identities)).

Retained Modal commands own authenticated task-router byte offsets. Output/cursor
commit atomically under expected-cursor fences; losing readers reread without
duplicating output or settling uncaptured tails. Router credentials remain in
memory. Legacy batch readers drain existing commands only, never reinterpret
locators as offsets. The reaper drains progressing output within bounded claims;
exit requires both streams' EOF. Fixed native lease-readiness probes share the
pre-dispatch guard; uncertain Starts observe their exact invocation within the
existing readiness budget.

Post-start recovery preserves IDs/cursors, budgets and writer fences.
Cancellation stays waiter-local; mixed faults never retry. Cleanup retains its
helper UUID/cursors.
An unavailable model-facing foreground observation commits the same durable
background-command handoff as a running result before exposing its UUID. The
turn's shell registration ends, but the process holder/admission and capture
gate remain. Exact router exec-state loss is observation uncertainty, never
process-group exit proof; protected reaper diagnostics retain its bounded
cause/status evidence. Finalizer containment logs identify outstanding writer
kinds, and host force-stop intent survives a masking Temporal shutdown error.

Legacy retained Modal commands use the existing drain once the group is unused
for `OPENGENI_SANDBOX_IDLE_COMMAND_CONTAINMENT_MS` and no active command printed
output in that window; they settle lost with a notice. A held input wait or a
pending approval or human-input request is not use: the box is saved, stopped and
resumed on demand, and the stop notice waits for a later turn instead of
waking the session. A recovering turn under
an effective pause does not retain the machine once physical writers have
quiesced and the idle window has elapsed; workspace capture precedes stop,
while turn history and pause state survive. Command backoff never
suppresses rotation's provider-lifecycle checks. Set that window to `0` to disable
new idle-command enrollment; provider-deadline containment and already enrolled
drains remain active. Details: `docs/run-lifecycle.md`.

`apps/worker/src/retained-process-retry.ts` caps retained observation backoff at
the exact Modal lease's rotation lead boundary, then reaper cadence; cancellation,
capture and settlement proofs remain unchanged.

Scheduled deadline rotation stops legacy commands where possible, then captures
after bounded grace with a quiesced owner, exact lease fence and no other
holders/mutation admissions. Survivors settle lost after capture; supervised
commands retain separate proof. Details:
`docs/design/modal-workspace-durability-2026-09-23.md`.

Desktop/browser images and daemons release separately. Desktop/terminal data
use the relay; the control plane retains authority. Large file writes require
connection-fenced transactional transfers and verified receipts, never blind replay.

Canonical: `packages/runtime/src/sandbox/`,
`apps/worker/src/activities/sandbox-lease.ts`,
`apps/worker/src/sandbox-snapshot-diagnostics.ts` (shared redacted warm/drain failure classification),
[`connected-machines.md`](connected-machines.md), [`rigs.md`](rigs.md), and
[`deployment.md`](deployment.md).

---

Turn-end review capture and the turn-end recovery snapshot give way when the session peek would start the next turn (`createTurnEndNextTurnProbe`: `peekSessionWork` through `sessionWorkPeekStartsTurn`), and the capture fences late commits. Queued or machine input that starts a turn, an answer to the turn's question, a passed wait or question deadline or a compaction request stops it; input that will only wait, and a superseded wait past its deadline, do not.

Before tools close the peek ignores only the settling attempt's open processes (`TurnEndSettlingAttempt`, `settling`); a write of its own that nothing settles still holds the next turn, unless its quiesced release settles it (`ownTurnWritesSettleIn`). A capture that gave way is run again after the close when a process outlived it (`strict`), so the revision is not lost to a turn that still waits.

A goal continuation armed at settlement is materialized by the workflow's own goal step from that gate (`createTurnEndGoalContinuation`), so it does not wait for the capture; a paced one is not retried before its deadline.

A child with nothing left to do settles idle and reports its result before its credential cleanup and capture (`reportChildResultAtTurnEnd`), and finalization moves that report to the final episode key so the workflow's idle settlement reports it once. A wait that is still held or due blocks that report; a superseded one is finished in the same settlement, before the report's key is read.

The snapshot is skipped only when the next turn starts at once and takes the box (a compaction-only turn does not): there is no idle window to protect, and that turn holds the same box under the periodic snapshot's interval bound.

Its cancellation signal also fences admission of queued per-file Git reads; already-started reads retain output collection and exact spool cleanup. Single-read files and unique storage keys isolate cleanup. Recovery snapshots retain their separate fifteen-minute cadence.

Showing one commit to a person (`gitShow`) has one time limit and one size limit for all its Git reads, and returns what fits: a file over a limit is `truncated`, and `filesTruncated` says the file list itself was cut. Git runs in its own process group in the sandbox, which the capture kills at a limit, or when a caller that left asks for it through a second command. The turn-end capture sets no such limits, because a stored review must be complete.

## 9. Data and storage

| System | Architectural role | Recovery expectation |
| --- | --- | --- |
| Postgres | Sessions, turns, attempts, events, authority, configuration, ledgers, goals, usage, and workflow obligations | Durable system of record |
| Temporal | Long-lived orchestration and activity dispatch | Reconstructs behavior from workflow history plus Postgres activities |
| Postgres orchestrator (`OPENGENI_ORCHESTRATOR=postgres`, default off) | Replaces Temporal for the same orchestration: session leases, turn dispatch, timers, pg-boss jobs and user schedules, in Postgres tables; Temporal can then be absent | Coordination state only; recovers from leases, dispatch rows and Postgres obligations. See [`postgres-orchestrator.md`](postgres-orchestrator.md) |
| NATS Core | Live fanout, invalidation, request/reply, and Connected Machine transport | Reconnect and rebuild from durable truth |
| Object storage | Files, generated media, recordings, exports, retained evidence, archived chats and portable sandbox archives | Provider durability, Postgres ownership receipts and [independent object backups](backups.md#archived-chats-need-object-storage) |
| Sandbox/provider storage | Live workspace and optional native checkpoints | Must be fenced and represented by durable lease/checkpoint evidence |
| Search indexes | Canonical Knowledge retrieval projections | Rebuildable from authorized source records |

`@opengeni/db` owns cross-service Postgres contracts, forward migrations, and
runtime-role/RLS posture.
Readiness is forward-compatible only for entirely unknown, securely shaped
objects; named-object ACL, RLS and capability contracts remain exact. Migrations
declare each runtime right in `opengeni_private.runtime_access_contract`; an
unknown table with rights or a callable SECURITY DEFINER routine passes only when
its row says exactly the same
([declaring runtime access](migrations-expand-contract.md#declaring-runtime-access)).
The explicit removed-feature retirement inventory additionally permits absent
legacy tables while preserving their exact contracts when present; it does not
authorize dropping live SQL dependencies. See
[retirement sequencing](migrations-expand-contract.md#retiring-removed-feature-schema).
The pinned previous-binary inspector/evaluator CI and its release bootstrap are
documented in [expand/contract migrations](migrations-expand-contract.md#pinned-previous-binary-readiness).
The migration runner partitions the live pending ledger into a posture-inert rolling prefix,
maintenance span and eligible post-release suffix. Phase execution is cumulative
and serialized by the existing advisory lock; default execution still applies
everything. See [the phase contract](migrations-expand-contract.md#release-phases).
The migration ledger keys receipts by full SQL filename, not ordinal. Published
SQL names and bytes remain immutable, including historical duplicate ordinals.
The source guard permits a duplicate group already present together on one
protected base (`origin/main` or `origin/production`, not a custom comparison
base); independent cross-branch allocations and new collisions still
fail. See [migration rules](rules/migrations.md).
Managed PostgreSQL may preinstall pgvector for restricted migrators. The
explicit initial-migration opt-in verifies its public extension-owned type;
see [deployment](deployment.md#database-identities-and-runtime-posture).

Postgres owns file access/liveness; fork screenshots require ancestry and copied receipts, preserving RLS.
Storage endpoints and signed URLs are transport details; keep URLs, object keys,
and provider identities out of prompt history when a provider-neutral receipt suffices.

Search resolves authorized organization/workspace/user scope before ranking;
ACL tags and relevance never replace access control.

Canonical: `packages/db/src/schema/` (one module per table area),
`packages/db/src/runtime-posture.ts`,
`packages/storage/src/index.ts`, `packages/documents/src/index.ts`,
[`knowledge.md`](knowledge.md), and
[`force-rls-migration-backfills.md`](force-rls-migration-backfills.md).

---

Verified human Skill approvals activate folders under scope/head checks;
agents/delegates cannot authorize them. Editor removal uses the human-authorized
content API/SDK and replayable lifecycle. See [`skills-lifecycle.md`](skills-lifecycle.md).

## 10. Security and access model

- **Authenticate, authorize, then query.** API middleware establishes the
  principal and deployment perimeter; core resolves workspace/account grants;
  database transactions install matching RLS context.
- **RLS is a real boundary.** Standalone runtime roles are non-owner,
  non-superuser, and non-bypass. Missing or mismatched tenant context fails
  closed.
- **Allowance attribution never widens visibility.** Triggers mirror frozen
  payer facts into content-free FORCE-RLS receipts that owners read instead of
  private sources. Receipts grant no authority and outlive source retention.
- **Human, service, API-key, and agent identities are distinct.** Provenance is
  not authority. Personal-resource execution requires the exact permitted
  human snapshot; worker identity never substitutes for it.
- Personal workspaces exclude organization callbacks; disabled providers
  pause inheritance. MCP credentials bind URLs; identity is informational.
- **Secrets and arbitrary content are different.** Configured credentials are
  authenticated-encrypted and read through explicit capability boundaries.
  Agents use them by reference, resolved only where a tool runs. Model
  context is append-only and agent-visible content is never rewritten or
  masked for secrecy; no heuristic guesses whether text is secret
  (docs/secrets.md, "Agent-visible content"). A workspace admin can remove a
  known secret or a built-in secret shape from chosen sessions' stored
  history with the explicit scrub; see docs/secrets.md, "Removing secrets
  from stored history".
- **Tool visibility is not permission.** Session selection, capability state,
  connection ownership, action policy, approval, exact attempt, and live
  provider authority all participate in execution.
- **External side effects require replay policy.** Safe reads may retry within
  a reviewed boundary. Mutations use idempotency receipts or stop as
  outcome-unknown after an ambiguous provider start.
- **Network destinations are constrained.** Credential-bearing HTTP uses the
  shared pinned transport or a reviewed provider adapter. Tool arguments do not
  choose arbitrary credential destinations.
- **Connected Machine transport is tenant-scoped.** NATS credentials, subjects,
  enrollment generation, connection instance, operation identity, and relay
  tokens prevent machine/viewer access across workspaces or epochs.
- **Sandbox credentials are least-lived and least-scoped.** Ambient credentials enter
  managed sandboxes only through host preparation profiles and explicit allowlists.
  Connected Machines retain their environment.

Canonical: [`../SECURITY.md`](../SECURITY.md),
[`credentials.md`](credentials.md), [`secrets.md`](secrets.md),
[`session-mcp-servers.md`](session-mcp-servers.md),
[`organization-tenancy.md`](organization-tenancy.md), and
[`agent-session-authority.md`](agent-session-authority.md).

---

## 11. Build, test, and release

Toolchains: Bun/strict TypeScript; Cargo for Rust agent/relay.
Unit tests/typechecking are infrastructure-free; integration/end-to-end/browser/artifact-runtime/live
lanes declare services/credentials.

Manifests/Changesets/CI/release scripts govern evidence-bound npm/image/Helm/Rust
publication, retaining source identity. Web builds target both CPUs.
`scripts/canary-source-admission.ts` admits an exact normally merged protected-main
ancestor only with successful exact-source main CI. The current-main publication
controller remains separate from its package-source checkout. Ancestor tarballs
use supplied Sigstore provenance naming both source and controller, without changing
GitHub's identity environment; ordinary current-head provenance stays unchanged.
Split-source receipt V2 is explicitly outside canonical V1 receipt-only recovery.
The trusted publisher's Node entrypoint is Bun-bundled but runs on pinned native
Node for official Sigstore/TUF cryptography; package builds and packing stay on
Bun. Signed split-source bundles survive failures as separate, hash-linked public
provenance evidence. Diagnostic categories do not settle unknown registry writes.
Canary packages prepack the complete cohort and retain write acknowledgements in
the credentialed `publish` job. npm accepts writes with 202 and processes them
asynchronously, so a separate credential-free `confirm` job waits for every
version with time-based backoff, rereads the complete cohort strictly, and only
then produces Site pins. Re-running a failed `confirm` job resumes waiting without
publishing. Verification selects current tags and one immutable version manifest;
pre-write discovery is unchanged.
An uncertain publication never automatically replays; signed-byte acceptance remains separate.
For a completely acknowledged failed canary, the protected
`reconcile-canary-publication.yml` controller can independently verify retained
origin receipts, signed archive bytes and a fresh complete metadata cohort using
GETs only. Historical source is immutable JSON input, never executable recovery
code. Separate linked receipt/pin artifacts preserve the failed producer and
missing original Site artifact, with `promotionEligible: false`; they require
explicit manual staging consumer authority and do not change production controls.
See the bounded protocol and trust-fetch exception in `CONTRIBUTING.md`.
`reconcile-production-packages.yml` reconciles npm availability independently of acceptance.

Commands: [`../AGENTS.md`](../AGENTS.md), [`../CONTRIBUTING.md`](../CONTRIBUTING.md).
Toolchain: [`toolchain.md`](toolchain.md).

---

## 12. Deployment

Typed `@opengeni/deployment` profiles derive validated standalone/embedded
environments, preflights, stack plans and runtime artifacts.

Helm owns applications/integrations; cloud Terraform roots/stack wrappers compose
external infrastructure. Bundled Postgres/Temporal/NATS/storage templates
serve development, CI, conformance and documented single-machine fixtures.
They are not production defaults.

Migration and catalog-import Jobs consume incoming-release settings snapshots
(`deploy/helm/opengeni/templates/job-settings.yaml`), rendered through the same
ConfigMap/Secret templates as ordinary workloads and ordered before each Job's
hook. Pre-upgrade hooks never depend on the previous workload ConfigMap; external
Secrets remain operator-provisioned references. See the chart's hook settings contract.

The turn-worker's default-off queue-demand scaler is a separate
schema-v1 Helm contract: fresh global Temporal ACTIVITY queue MAX plus SDK
all-non-local-activity occupancy, UID-complete Running/draining coverage, and
Namespace custom metrics. Dedicated scaler recording rules do not rewrite
legacy alerts. Initial downscale remains disabled; source support is not
production recovery acceptance. See [`worker-autoscaling.md`](worker-autoscaling.md).
Producer boundaries: `apps/worker/src/turn-task-queue-reader.ts` owns the
native queue-read lifecycle; `apps/worker/src/turn-worker-activity-telemetry.ts`
owns SDK all-activity count/validity through drain. Original validity deadlines
(45-second queue producer budget, 60-second raw/activity budget), atomic
positive classification-stage completion and same-evaluation UID coverage
fence the dedicated recording-rule pipeline. Rules, HPA selectors and adapter
queries bind all five source identity labels; the adapter checks both
final-series age and same-evaluation, all-label-matched deadline companions
before aggregation, independently of request matchers. Identity labels live
on every recording rule, not the group; semantic fixtures cover Prometheus
2.55.1 and 3.5.0 without claiming all engine/CRD versions are qualified.

Procedures, provider requirements, activation and recovery: [`deployment.md`](deployment.md).
Host ports/in-process composition: [`embedding.md`](embedding.md).

---

## 13. If you are changing X, read Y first

Topics: [`README.md`](README.md). Rules for each area, short and required reading: [`rules/`](rules), indexed in [`../AGENTS.md`](../AGENTS.md).

### Runtime and orchestration

| Change area | Canonical source | Read first |
| --- | --- | --- |
| Session workflow, wake delivery, or `continueAsNew` | `apps/worker/src/workflows/session.ts` | [`run-lifecycle.md`](run-lifecycle.md) |
| Postgres orchestrator (session coordinator, turn dispatch, jobs, schedules, cutover between engines) | `packages/orchestrator/` (engine), `apps/worker/src/orchestrator/` and `apps/api/src/orchestrator/` (workflows and wiring) | [`postgres-orchestrator.md`](postgres-orchestrator.md), [`deployment.md`](deployment.md) |
| Turn claim, execution, settlement, or recovery | `apps/worker/src/activities/agent-turn/`, `packages/runtime/src/provider-quota.ts` | [`run-lifecycle.md`](run-lifecycle.md) |
| Session Debug model-visible context | `packages/runtime/src/model-request-capture.ts`, `packages/runtime/src/model-provider-client.ts`, `packages/runtime/src/model-context-inspector.ts`, `packages/react/src/app/components/session/model-context-inspector.tsx`, `packages/react/src/app/components/session/context-text-reader.tsx` | [`run-lifecycle.md`](run-lifecycle.md#debug-context-capture) |
| Goals and continuations | `apps/worker/src/activities/goals.ts`, `packages/db/src/` | [`goals.md`](goals.md) |
| Decision cards | `packages/db/src/decision-cards/`, `packages/core/src/domain/decision-cards.ts`, `apps/api/src/mcp/decision-card-tool.ts`, `apps/api/src/routes/decision-cards.ts` | [`decision-cards.md`](decision-cards.md) |
| Approval or structured human input | `apps/worker/src/activities/agent-turn/stream-attempt/open-waits.ts`, `apps/api/src/routes/sessions/` | [`human-input.md`](human-input.md) |
| Schedules | `packages/core/src/domain/scheduled-tasks/`, `apps/api/src/temporal-schedule-sync.ts`, `apps/worker/src/activities/scheduled-tasks/` | [`reliability-fixes.md`](reliability-fixes.md), [`scheduled-task-access.md`](scheduled-task-access.md), [`slack-bot.md`](slack-bot.md) |
| Event-triggered automations | `packages/core/src/domain/event-triggers/` | [`automations-and-events.md`](design/automations-and-events.md) |
| Child sessions or depth policy | `packages/core/src/domain/sessions/`, `packages/core/src/session-authorization.ts` | [`nested-agent-depth.md`](nested-agent-depth.md) |
| Bots: chat description, avatar and bot templates | `packages/contracts/src/bots.ts`, `apps/api/src/mcp/session-profile-tools.ts`, `apps/api/src/routes/bot-templates.ts`, `packages/core/src/domain/bot-templates.ts`, `packages/db/src/agents.ts` (bot templates are agents) | [`bots.md`](bots.md) |
| Agents (Slack agents and bot templates merged; expand/contract, legacy drop) | `packages/db/src/agents-schema.ts`, `packages/db/src/agents.ts`, `packages/db/drizzle/1243_agents.sql`, `packages/db/drizzle/1244_session_agents.sql`, `packages/db/drizzle/1380_agent_slack_install_workspace.sql` (contract), `packages/db/drizzle/1445_slack_agents_drop.sql` (legacy drop) | [`agents.md`](agents.md) |
| Agents in the app: Agents page, agent page and form, composer agent chip, chat header chip, Slack availability | `packages/react/src/app/components/agents/`, `packages/react/src/app/lib/agents.tsx`, `packages/react/src/app/lib/composer-agent.tsx`, `packages/react/src/app/lib/session-agent.ts`, `apps/web/src/routes/agents.tsx`, `apps/web/src/components/agents/` | [`agents.md`](agents.md) |
| Console agents (organization agents): data layer, management API, tool servers and end users' tool logins | `packages/contracts/src/organization-agents.ts`, `packages/db/src/organization-agents.ts`, `packages/db/drizzle/1505_organization_agents.sql`, `packages/core/src/domain/org-tool-servers.ts`, `apps/api/src/routes/organization-agents.ts` | [`agents.md`](agents.md#console-agents) |
| Console agents at runtime: create, worker chats, claim gate, tool logins, publish moves | `packages/core/src/domain/org-agents.ts`, `packages/core/src/domain/org-agent-moves.ts`, `packages/db/src/organization-agent-runtime.ts`, `apps/worker/src/activities/agent-turn/org-agent-tool-logins.ts`, `apps/worker/src/activities/org-agent-publish-move.ts` | [`run-lifecycle.md`](run-lifecycle.md#organization-agents) |
| Automatic or human session titles | `packages/contracts/src/session-titles.ts`, `apps/api/src/mcp/server.ts`, `packages/core/src/domain/sessions/`, `apps/worker/src/activities/agent-turn/session-title.ts`, `packages/db/src/` | [`run-lifecycle.md`](run-lifecycle.md) |
| Realtime browser conversation | `packages/sdk/src/realtime.ts`, `packages/react/src/realtime/`, `apps/api/src/session-realtime-context.ts` | [`run-lifecycle.md`](run-lifecycle.md), package READMEs |
| Conversation target context / cross-session receipt reads | `packages/contracts/src/session-target.ts`, `packages/db/src/session-target.ts`, `apps/api/src/mcp/server.ts` | [`session-monitoring-mcp.md`](session-monitoring-mcp.md); non-authoritative context, existing Send/Steer delivery |

### Contracts, access, and persistence

External actors and Site viewer authority: [embedding authority internals](embedding-authority-internals.md).
External membership lookup and opt-in grant/cancellation receipts reuse native
organization-workspace lifecycle authority; see [external membership operation recovery](external-membership-operations.md).

| Change area | Canonical source | Read first |
| --- | --- | --- |
| Wire type, enum, permission, or event | `packages/contracts/src/` | §3.7 and contract-parity tests |
| Setting, default, or boot validation | `packages/config/src/settings/` | [`deployment.md`](deployment.md) when operator-visible |
| Authentication or workspace grants | `packages/core/src/access/index.ts`, `apps/api/src/http/auth.ts` | [`../SECURITY.md`](../SECURITY.md) |
| Managed browser login actors or session sets | `packages/contracts/src/managed-auth-session-sets.ts`, `packages/core/src/managed-auth-session-sets.ts`, `apps/api/src/routes/managed-auth-session-sets.ts` | [`browser-login-session-sets.md`](browser-login-session-sets.md) |
| Agent access to peer sessions or memory scope | `packages/core/src/session-authorization.ts`, `test/session-agent-access-contract-surface.test.ts` | [`agent-session-authority.md`](agent-session-authority.md) |
| Advisory work discovery or durable work claims | `packages/contracts/src/work-claims.ts`, `packages/db/src/work-claims.ts`, `packages/db/src/sessions/discovery.ts`, `apps/api/src/` | [`work-discovery.md`](work-discovery.md), [`agent-session-authority.md`](agent-session-authority.md) |
| Schema, repository, RLS, or migration | `packages/db/src/`, `packages/db/drizzle/` | [`force-rls-migration-backfills.md`](force-rls-migration-backfills.md) |
| Organization, personal resources, or private sessions | `packages/db/src/`, `packages/core/src/access/` | [`organization-tenancy.md`](organization-tenancy.md) |
| Human account deletion | `apps/api/src/routes/account-deletion.ts`, `apps/worker/src/workflows/account-deletion.ts`, `packages/db/src/account-deletion.ts` | [`account-deletion.md`](account-deletion.md) |
| Opengeni Console review, managed workspaces, review level or audit log | `packages/contracts/src/console.ts`, `packages/db/src/console.ts`, `apps/api/src/routes/console.ts`, the web app's `/console` routes | [`opengeni-console.md`](opengeni-console.md) |
| Organization API-key policies, presets, or shared-workspace scope | `packages/contracts/src/organization-access.ts`, `packages/core/src/access/`, `apps/api/src/routes/api-keys.ts` | [`product-integration.md`](product-integration.md#explicit-organization-key-policies) |
| Organization recovery custody or workspace ownership | `packages/contracts/src/organization-recovery.ts`, `packages/db/src/organization-recovery.ts`, `apps/api/src/routes/organization-recovery.ts` | [`organization-recovery.md`](organization-recovery.md), [`organization-tenancy.md`](organization-tenancy.md) |
| Vaults, `{{secret:…}}` references, secret delivery, or secret reads | `packages/contracts/src/vaults.ts`, `packages/core/src/domain/vaults/`, `packages/db/src/vaults.ts`, `packages/vaults/`, `apps/api/src/routes/vaults.ts` | [`secrets.md`](secrets.md) |
| Credential profiles (per-command CLI credentials) | `packages/contracts/src/credential-profiles.ts`, `packages/core/src/domain/credential-profiles.ts`, `packages/db/src/credential-profiles.ts`, `packages/runtime/src/sandbox/credential-profile-delivery.ts`, `apps/api/src/routes/credential-profiles.ts` | [`secrets.md`](secrets.md#credential-profiles) |
| Connections and credential ownership | `apps/api/src/routes/connections/`, `packages/db/src/connection-token-resolver.ts` | [`credentials.md`](credentials.md) |
| Integration policy | `packages/db/src/organization-integration-policy.ts`, `apps/api/src/routes/organization-integration-policy.ts` | [`organization-integration-policy.md`](organization-integration-policy.md) |

### Models, tools, and compute

| Change area | Canonical source | Read first |
| --- | --- | --- |
| Model registry, routing, pricing, provider identity, OpenAI-compatible or Claude inference | `packages/config/src/models/`, `packages/config/src/billing/`, `packages/runtime/src/model-provider*.ts`, `packages/runtime/src/chat-reasoning.ts`, `packages/runtime/src/anthropic-messages.ts` | [`model-providers.md`](model-providers.md) (start at Configuring inference) |
| Claude sign-in, renewal or quota | apps/api/src/routes/claude-subscription-accounts.ts, packages/db/src/claude-subscription-account-tokens.ts | [model-providers.md](model-providers.md#claude-subscription-usage) |
| Codex subscription authority or capacity | `packages/codex/`, `apps/worker/src/activities/agent-turn/codex-core-capacity.ts`, `packages/db/src/subscription-core-codex.ts`, `packages/db/src/subscription-core-codex-adapter.ts` | [`codex-subscription-rotation.md`](codex-subscription-rotation.md) |
| Shared subscription core (policy, reference model, runtime, adapters) | `packages/subscriptions/` (`src/reference-model.ts`, `src/adapter.ts`), `packages/db/src/subscription-core/`, `packages/db/src/subscription-core-providers.ts`, `apps/worker/src/activities/agent-turn/subscription-serving-capacity.ts` | [`subscription-accounts.md`](subscription-accounts.md), [`design/subscription-core-2026-10-07.md`](design/subscription-core-2026-10-07.md) |
| SuperGrok/xAI subscription authority or capacity | `packages/xai-subscription/`, `packages/db/src/subscription-core-xai.ts`, `packages/db/src/subscription-core-xai-adapter.ts`, `packages/db/src/subscription-core-xai-compat.ts` | [`supergrok-subscription.md`](supergrok-subscription.md) |
| Google Antigravity personal subscription | `apps/api/src/routes/antigravity.ts`, `packages/db/src/subscription-core-antigravity*.ts`, `apps/worker/src/activities/agent-turn/antigravity-core.ts`, `packages/antigravity-subscription/` | [Model providers](model-providers.md#google-antigravity-subscription-experimental-disabled-by-default) |
| Cursor personal subscription | `apps/api/src/routes/cursor.ts`, `packages/db/src/subscription-core-cursor*.ts`, `apps/worker/src/activities/agent-turn/cursor-core.ts`, `packages/runtime/src/cursor-subscription.ts`, `scripts/local-engines/` | [Model providers](model-providers.md#cursor-subscription-experimental-disabled-by-default) |
| First-party MCP, Codemode, or tool selection | `apps/api/src/mcp/`, `packages/codemode/`, `packages/runtime/src/` | [`mcp-surfaces.md`](mcp-surfaces.md) |
| Compact MCP session discovery and child management | `packages/contracts/src/session-mcp-projections.ts`, `apps/api/src/mcp/session-view.ts`, `apps/api/src/mcp/session-tools.ts`, `packages/db/src/sessions/discovery.ts` | [`session-monitoring-mcp.md`](session-monitoring-mcp.md) |
| Per-session MCP or action approval | `packages/core/src/domain/sessions/`, `apps/worker/src/activities/agent-turn/tool-environment/` | [`session-mcp-servers.md`](session-mcp-servers.md) |
| Standalone inline MCP credential rotation | `packages/core/src/application/session-mcp-credential-rotation.ts`, `packages/db/src/session-mcp-credential-rotation.ts` | [`session-mcp-servers.md`](session-mcp-servers.md#standalone-inline-credential-rotation) |
| Web search (hosted vs provider), search adapters, or their billing | `packages/config/src/web-search.ts`, `packages/runtime/src/web-search/`, `apps/worker/src/activities/agent-turn/web-search.ts`, `packages/core/src/domain/web-search-billing.ts` | [`web-search.md`](web-search.md) |
| Capabilities or integration definitions | `packages/capabilities/`, `packages/core/src/domain/capabilities/` | [`capabilities.md`](capabilities.md) |
| Sandbox backend or provider registry | `packages/runtime/src/sandbox/providers/`, `packages/contracts/src/sandbox/backends.ts` | §3.9 and [`rules/sandboxes.md`](rules/sandboxes.md) |
| Lease, snapshot, reaper, or active target | `apps/worker/src/activities/sandbox-lease.ts`, `packages/runtime/src/sandbox/routing/` | §8 and [`connected-machines.md`](connected-machines.md) |
| Connected Machine agent or protocol | `agent/`, `agent/proto/opengeni_agent.proto`, `packages/runtime/src/sandbox/selfhosted/` | [`connected-machines.md`](connected-machines.md) |
| Browser or computer interaction | `packages/interaction/`, `packages/browserd/`, `apps/browser-extension/` | [`connected-machines.md`](connected-machines.md), [experimental context pooling](design/ephemeral-chromium-context-pool.md) |

### Knowledge, artifacts, integrations, and clients

| Change area | Canonical source | Read first |
| --- | --- | --- |
| Knowledge retrieval, source preparation, or review | `packages/db/src/knowledge-entries.ts`, `packages/core/src/domain/knowledge*.ts`, `apps/api/src/routes/knowledge.ts` | [`knowledge.md`](knowledge.md), [`scoped-knowledge.md`](scoped-knowledge.md) |
| Knowledge, Skills, instructions, organization identity, or Agent learning | `packages/db/src/`, `packages/runtime/src/workspace-governance.ts`, `packages/runtime/src/agent-instructions/` | [`workspace-state.md`](workspace-state.md) and the linked authority doc |
| Editable artifacts | `packages/artifact-tool/`, `packages/core/src/domain/editable-artifacts/` | [`artifact-engine.md`](artifact-engine.md), [`artifact-collaboration.md`](artifact-collaboration.md) |
| App webhooks and app notifications (`site.notify`) | `packages/contracts/src/app-webhook.ts`, `packages/db/src/app-webhooks.ts`, `apps/api/src/app-webhooks/service.ts`, `apps/api/src/app-notify/service.ts`, `apps/api/src/routes/app-webhooks.ts`, `apps/api/src/mcp/app-webhook-tools.ts` | [`app-webhooks.md`](app-webhooks.md) |
| App server code (`site.server.fetch`, Dynamic Workers) | `packages/contracts/src/app-server.ts`, `packages/db/src/app-server.ts`, `apps/api/src/app-server/`, `apps/api/src/routes/app-server.ts`, `apps/api/src/mcp/app-server-tools.ts`, `apps/site-gateway/src/app-server.ts`, `packages/sdk/src/site-server.ts` | [`app-server-code.md`](app-server-code.md) |
| App data sync (no-model refresh of Site Data from a connected tool) | `packages/contracts/src/app-sync.ts`, `packages/db/src/app-sync.ts`, `apps/api/src/app-sync/`, `apps/api/src/routes/app-sync.ts`, `apps/api/src/mcp/app-sync-tools.ts`, `apps/worker/src/activities/scheduled-tasks/`, `packages/react/src/app/lib/app-sync-opt-in.tsx` | [`app-sync.md`](app-sync.md) |
| Site Data (Site collections, files, access modes, quotas, App change events) | `packages/db/src/site-data.ts`, `packages/db/src/site-data-policy.ts`, `packages/db/src/app-activity-events.ts`, `apps/api/src/site-data/`, `apps/api/src/routes/site-data.ts`, `apps/api/src/mcp/site-data-tools.ts`, `packages/sdk/src/site-data.ts` | [`site-data.md`](site-data.md) |
| App packages (export, install, upgrade with Skills and automations, updates and going back, the Apps page, export file cleanup, syncs hook) | `packages/contracts/src/app-package.ts`, `apps/api/src/app-packages/`, `apps/api/src/routes/app-packages.ts`, `apps/api/src/mcp/app-package-tools.ts`, `packages/react/src/app/routes/apps.tsx` | [`app-packages.md`](app-packages.md) |
| Generated images or media | `apps/worker/src/activities/generated-images.ts`, `packages/contracts/src/image-generation.ts` | [`image-generation.md`](image-generation.md) |
| Composer voice input and dictation | `packages/contracts/src/recordings.ts`, `apps/api/src/routes/recordings/`, `packages/react/src/hooks/use-voice-input.ts` | [`transcription.md`](transcription.md) |
| Stateless model calls (chat and typed decisions) or session titles | `apps/api/src/model-calls/`, `apps/api/src/routes/chat-completions.ts`, `apps/api/src/routes/decisions.ts`, `packages/runtime/src/single-model-call.ts`, `packages/runtime/src/configured-decision-model.ts` | [`chat-completions.md`](chat-completions.md), [`model-inference.md`](model-inference.md) |
| Composer draft submission or native embedding host seam | `packages/core/src/application/composer-submit.ts`, `apps/api/src/routes/sessions/`, `packages/react/src/embedded-session-client.ts` | [`embedding.md`](embedding.md), package READMEs, and §7.1 |
| Providers and social connectors | `apps/api/src/integrations/`, `apps/api/src/mcp/`, `packages/core/src/application/new-session-drafts.ts`, `packages/network/src/mcp-oauth-discovery.ts`, `packages/github/` | [`integrations-design.md`](integrations-design.md), [`github-app.md`](github-app.md), [`google-drive.md`](google-drive.md), [`slack-bot.md`](slack-bot.md), [`social-connectors.md`](social-connectors.md), [`fiken.md`](fiken.md) |
| Microsoft Teams delegated tools and bot conversations | `packages/capabilities/src/integration-definitions.ts`, `apps/api/src/integrations/teams-bot/`, `apps/api/src/integrations/teams-protocol.ts`, `apps/api/src/integrations/teams-group.ts`, `apps/api/src/integrations/teams-admin-proof.ts`, `apps/api/src/integrations/teams-onboarding-limit.ts`, `packages/db/src/teams-conversations.ts` | [`microsoft-teams-release-readiness.md`](microsoft-teams-release-readiness.md) |
| Nango-backed integrations (backend switch, Connect, proxy, tools bridge, usage) | `packages/contracts/src/nango.ts`, `packages/capabilities/src/nango.ts`, `packages/db/src/nango-integrations.ts`, `packages/core/src/domain/nango-integrations.ts`, `packages/runtime/src/nango-transport.ts`, `packages/runtime/src/nango-tools-mcp.ts`, `apps/api/src/integrations/nango-connect.ts`, `scripts/operator/nango.ts` | [`nango.md`](nango.md) |
| Slack user-token MCP tools and shared provider quota | `packages/runtime/src/slack-rest-mcp.ts`, `packages/contracts/src/slack-rest-mcp.ts`, `packages/db/src/slack-api-rate-limits.ts` | [`design/first-party-mcp-bridges.md`](design/first-party-mcp-bridges.md), [`slack-bot.md`](slack-bot.md) |
| Slack app identity and icons | `packages/contracts/src/slack-bot-scopes.ts`, `scripts/generate-slack-bot-icons.ts`, `deploy/slack/` | [`slack-bot.md`](slack-bot.md) |
| Slack bot availability, scheduled posting and prepared delivery | `packages/db/src/organization-slack-bots.ts`, `apps/api/src/routes/slack-bot-access.ts`, `apps/api/src/integrations/slack-bot/` | [`slack-bot.md`](slack-bot.md) |
| Slack task files | `apps/api/src/integrations/slack-task-file-upload.ts`, `apps/api/src/integrations/slack-file-upload-flow.ts`, `packages/db/src/slack-file-uploads.ts` | [`slack-bot.md`](slack-bot.md#explicit-file-delivery-in-the-task-thread) |
| HTTP routes or SSE | `apps/api/src/app.ts`, `apps/api/src/http/sse.ts` | §4, [`../packages/sdk/README.md`](../packages/sdk/README.md), and [`design/api-compatibility-policy.md`](design/api-compatibility-policy.md) for public routes |
| SDK, React, or browser bundle surface | `packages/sdk/src/`, `packages/react/src/`, `packages/sdk/test/core-bundle-boundary.test.ts`, `packages/sdk/test/browser-client-surface.test.ts`, `scripts/public-api/` | Package READMEs, §3.10, §7.6, and [`design/api-compatibility-policy.md`](design/api-compatibility-policy.md) |
| Startup loading, per-turn activity rows, timing diagnostics | `packages/react/src/timeline/activity-rail.tsx`, `projection.ts`, `packages/react/src/app/components/session/inspector.tsx` | [`design/genie-loading.md`](design/genie-loading.md) |
| Stock web console | `apps/web/src/` | [`command-palette.md`](command-palette.md) for command behavior |
| Standalone product integration | `packages/sdk/`, `packages/react/`, `.agents/skills/opengeni-client/` | [`product-integration.md`](product-integration.md), [`embedding-workbench.md`](embedding-workbench.md), [`workspace-integrations.md`](workspace-integrations.md) |
| Workspace/member usage allowances | `packages/contracts/src/usage-allowances.ts`, `packages/db/src/usage-allowances.ts`, `apps/api/src/routes/usage-allowances.ts`, `packages/react/src/usage.ts` | §3.12 and [`usage-allowances.md`](usage-allowances.md) |
| Per-task (root session) usage limits | `packages/contracts/src/session-usage-limits.ts`, `packages/db/src/session-usage-limits.ts`, `packages/core/src/session-usage-limits.ts`, `apps/worker/src/activities/agent-turn/admission.ts` | §3.13 and [`session-usage-limits.md`](session-usage-limits.md) |
| Organization/workspace callbacks | `packages/db/src/workspace-integrations.ts`, `apps/api/src/routes/workspace-integrations.ts`, `apps/api/src/routes/organization-integrations.ts`, `apps/api/src/workspace-webhook-dispatch.ts`, `apps/worker/src/activities/workspace-credential-provider.ts` | [`workspace-integrations.md`](workspace-integrations.md) |
| Advanced in-process embedding | `packages/core/`, `apps/api/`, `apps/worker/` | [`embedding.md`](embedding.md) |

### Operations

The standalone database backup runner (`scripts/backup.ts`, `scripts/backup/`)
uses PostgreSQL clients, Age and rclone without depending on the API or worker.
Deployment-owned scheduling and a dedicated credential boundary keep recovery
available during application failure. Its optional Helm CronJobs share a
persistent checkpoint/lock volume; the independent operator image is published
separately from runtime images. See [database backups](backups.md) for retention,
validation, isolated restoration and coverage limits.

The merge batcher (`scripts/batcher/`, run by `.github/workflows/merge-batcher.yml`)
is a stateless GitHub Actions pass, not part of the API or Temporal workers. Each
pass reads the queued PRs, the `batch/<id>` branch and that branch's CI from
GitHub, takes the next step and exits. It builds a candidate with GitHub's merge
API, tests it with ordinary `ci.yml` planned from the candidate's base, and lands
each member as one squash commit through the pull request merge API after checking
that every landed tree equals the tested tree. Main runs the full suite on a
cadence (`scripts/ci/main-approval-superseded.ts`); that run, not a batch, is the
release gate. See [merge batcher](merge-batcher.md) and [main CI](main-ci.md).

| Change area | Canonical source | Read first |
| --- | --- | --- |
| Deployment profile, Helm, Terraform, or conformance | `packages/deployment/`, `deploy/` | [`deployment.md`](deployment.md) |
| Build, CI, publishing, or release evidence | `package.json`, `.github/workflows/`, `scripts/release/` | [`../CONTRIBUTING.md`](../CONTRIBUTING.md), [`../AGENTS.md`](../AGENTS.md), [`main-ci.md`](main-ci.md) |
| Merge batcher and batch CI | `scripts/batcher/`, `.github/workflows/merge-batcher.yml`, `.github/workflows/ci.yml` | [`merge-batcher.md`](merge-batcher.md), [`rules/delivery.md`](rules/delivery.md) |
| Logs, traces, metrics, or dashboards | `packages/observability/`, `deploy/observability/` | [`application-observability.md`](application-observability.md), [`deployment.md`](deployment.md) Observability |
| Per-turn timing profiles (where a turn's time went) | `packages/db/src/turn-timing-profile.ts`, `packages/db/src/turn-timing-profile-store.ts`, `apps/worker/src/activities/turn-timing-profiles.ts` | [`turn-timing-profiles.md`](turn-timing-profiles.md) |

---

## 14. Keeping this current

Update ownership, invariants, flows, lifecycles and sources.
Keep mechanics and rollout in [`README.md`](README.md)'s focused docs.

Goals: [semantics](goals.md).

Filtered session page ownership and its maintenance boundary: [session pagination](session-pagination.md).

Session content blobs, legacy compaction and the idle-session archive: [session storage lifecycle](session-storage-lifecycle.md).

Workspace timers: [implementation and rollout](workspace-pause-timers.md).

Background maintenance must work with a `NOSUPERUSER NOBYPASSRLS` migration
owner. Migrations 0848–0849 keep the fourteen registered due checks read-only:
predicate-only, owner-private scheduling projections are maintained in the source
transaction by triggers; probes never acquire write capabilities or trust caller
scope settings. Source tables retain FORCE RLS. The due checks are conservative
work hints, not authorization or claim receipts. Fixed global claim/reaper bodies
still recheck the source rows and their original locks, lease identities and
fences. Where those bodies previously relied on owner RLS bypass, an
operation-specific, backend/transaction-bound private capability now admits only
the required table commands while the body runs. Each invocation removes its own
token, including error paths; deferred checkpoint validators attest their source
relation and borrow separate read-only authority for their invocation. Runtime
roles cannot read/write the projections or token ledger, call inner helpers, or
attach the validators to other tables. `runtime-posture.ts` checks ownership,
table/column ACLs and pinned helper search paths; maintenance tests migrate as the
strict owner by default. These migrations require a maintenance rollout because
older runtime-posture inventories reject the newly private helper functions.
Pause old runtimes, migrate and provision roles, then start the matching image;
do not restart the previous image against the new helper/grant contract.

### In-conversation connection setup

`SessionCapabilityCard` shares native Connection APIs; hosts retain authorization.
OAuth never replays tools. The web connection card reviews missing parent tool
selections before an explicit human click applies root-to-child updates through
the ordinary version-fenced API; child ceilings and accepted turn snapshots stay
unchanged. `packages/react/src/session-capability-policy.ts` owns that client
review/apply plan. Skills retain workspace scope/reviewed hashes.
Messages authorize sender accounts; queues, retries and children retain that
identity. Typed account-selection refusals preserve their diagnostic through the
HTTP envelope. Composers refresh the visible inventory without changing explicit
pins or retrying the refused input; the human reviews accounts and sends again. Personal schedules have immutable owners. Personal/Workspace setup
uses provider defaults unless explicitly chosen; reconnect preserves ownership.
See [sender-owned connections](design/sender-owned-connections.md) for account
selection, provider checks and migration.

`apps/worker/src/activities/mcp-credentials.ts` binds native credentials/refresh
to accepted user, connection, turn and attempt; physical requests recheck authority.
Gateway calls also recheck the caller. Shared turns never borrow credentials;
empty realtime creates capture none. Session-local definitions govern continued
turns and existing-session schedules. Retries retain selection.

Host callback/registry APIs and flags are removed; host references fail closed.
Historical replay guards grant no access. Cleanup and verification are tracked in
[MCP connection cutover](remote-mcp-credentials.md) and
[embedding authority internals](embedding-authority-internals.md).
Future suppliers must reuse native connections.

### Embeddable connection presentation

MCP OAuth account matching uses one owner/resource policy in
`apps/api/src/integrations/oauth-account-identity.ts`: verified repeats reuse an
active account; providers without identity proof permit one live account per
owner/resource. Explicit reconnect checks known identity and exact resource binding.
See [connection presentation](connection-presentation.md#duplicate-oauth-accounts).

Shared connection presentation and host boundaries: [embedding authority internals](embedding-authority-internals.md#connection-presentation).

### Public skill discovery

Workspace-authorized `GET /v1/workspaces/:workspaceId/skills/search?q=...` uses the
unauthenticated skills.sh adapter: no Vercel account, linking or key required.
The undocumented upstream compatibility endpoint's failures remain visible and
retryable, never empty results.
A deployment that set `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` never
contacts skills.sh or GitHub for Skills: the gate is in the two source clients
(`packages/core/src/domain/public-skill-sources.ts`), so the routes, Plugin
Skill components, the agent Skill tools and `skills_sync` all refuse with the
same reason. See [Outbound lookups](deployment.md#outbound-lookups).

Embeds use `OpenGeniClient.searchPublicSkills`, `SkillDiscovery` from
`@opengeni/react/connect`, and `@opengeni/react/connect.css`. Hosts supply queries
and preview/import callbacks. Debounced search requires two characters, never
auto-installs, and reuses source preview/pinned installation. Popular/trending
feeds are excluded.

Existing library installations remain manageable; uninstalled legacy entries
are unadvertised. `bundled_default_skills` includes document parsing and the
`code-review` guide (adapted from OpenAI Codex's Apache-2.0 review rubric, see its
`SOURCES.md`) independently of editable-artifact tools.

Plugin marketplace discovery uses `scripts/refresh-plugin-catalog.ts` →
`data/catalog/plugins-snapshot.json` → the workspace-authorized capabilities
API → SDK `discoverPlugins` → shared React `PluginDiscovery`. This metadata
catalogue does not confer installation compatibility. See [plugin catalogue](plugin-catalog.md).

[Headless-shell](headless-shell.md).

Claude subscription accounts use the shared core through the Claude adapter,
with provider-specific authentication, transport and usage decoding.
The encrypted account bundle owns token/account/device identity; public account
rows expose only permitted display metadata. Acceptance freezes workspace,
organization or explicit user authority independently of the current browser
user. Execution rechecks that frozen authority, live owner authority and the exact
serving account generation before every physical request. See the native Claude
section in model-providers.md and the maintenance activation in deployment.md.

### Slack connection and schedule authority

Slack bot availability is independent of incoming channel routing. The Slack
capability page exposes the same authorized installation inventory from each
workspace; detail requests retain the installation home scope and normal grants.
Organization sharing may cover all or selected same-organization workspaces.
Schedules and interactive turns use the same selected bot tools; a saved legacy
destination is a default, never a grant to add excluded tools. Bot preparation and
physical delivery retain exact attempt, connection/version, workspace and sharing
generation checks. SQL scheduled-run admission and live claim lock the selected
installation before its sharing row and validate the frozen sharing generation
and target workspace; neither requires installing another bot locally. Personal Slack Add and Reconnect use distinct creation and
exact-identity replacement semantics. See [Slack](slack-bot.md).
A verified Slack event callback is recorded into the Slack event source of the
bot's home workspace and of every workspace the live share covers
(`packages/core/src/domain/event-triggers/slack-source.ts`, migrations 1538
and 1552, one indexed lookup per callback once 1552's definer is granted);
the shared workspaces' deliveries are written after Slack is acknowledged;
see [Slack events for automations](slack-bot.md#slack-events-for-automations).

Workspace `defaultExecutionTarget` selects the placement of new root chats.
Explicit session placement and child inheritance take precedence. Schedules
opt into following it through `agentConfig.executionTarget: workspace_default`;
each accepted occurrence freezes its resolved machine in the execution snapshot.
Recovery never resolves a different default, and reusable/existing chats retain
their established placement. Removed targets fail without choosing another
computer. Workspace defaults may name only shared or organization machines;
ordinary live machine authority still applies. See
[Connected Machines](connected-machines.md).

Deployment operator context is configured through
`OPENGENI_DEPLOYMENT_AGENT_INSTRUCTIONS` and composed by runtime persistent
instruction inspection for both modular and legacy agents. Persona overrides
do not remove it. See `docs/local-development.md`.

Teams admission uses an internal durable inbox proof at native session/message commit
(`packages/core/src/application/teams-private-session.ts` and `packages/db/src/teams-private-session.ts`). It binds the exact installation generation, actor, linked human, route, message,
and current lease. Personal Teams conversations create private sessions in the sender's own
Personal workspace when they have one and Personal workspaces are on (the route's
`session_workspace_id`, migration 1097), otherwise in the authorized shared workspace under the
existing organization privacy policy. The route, inbox, outbox and link stay in the installation's
workspace; the proof verifies them there. This does not mint managed-browser authority or permit
installation in a Personal workspace, visibility changes, forks, or approvals.

Teams reply discovery uses a content-free sequence wake on relevant durable session events.
An invoker-rights trigger updates the reserved route in the event transaction; delivery still
checks the exact linked human and current session audience before reading reply content.
Idle routes are excluded from pump claims, and pending output keeps its durable delivery state.
The chat Archive action (`archiveHumanSessionWorkstream` in
`packages/core/src/application/session-commands.ts`) is the one archive, for
everyone, and needs session control regardless of who started the chat. It marks
the chat tree archived (`sessions.archived_at`) and schedules a delayed workflow
for the end of a ten-second Undo window; that workflow retires the chat's
one-time automations, pauses its goals, cancels its running work and stores it
through the idle-session archive. See [session storage
lifecycle](session-storage-lifecycle.md#archiving-a-chat).

Teams group chats use a separate native workspace-visible session namespace.
The Connector roster freezes exact Teams actor-to-Opengeni human mappings in
`teams_bot_routes.group_audience`; a membership revision fences roster lookup
against authenticated membership changes. Changes retire the old route rather
than transferring history. Native admission rechecks all linked members, sender
permissions and the exact group allowlist; each outbound part revalidates the
provider roster. Personal routes and private-session authority remain separate.
Welcome, help and unlink replies are fixed text chosen by installation and link
state, never agent turns; agent replies carry Teams' AI label and feedback
buttons, and feedback invokes are recorded as ordinary Opengeni feedback on the
chat and turn.
See [Teams release readiness](microsoft-teams-release-readiness.md).
