# Application trace and failure-diagnostic boundaries

`packages/observability` owns the application export contract. Public logs and
traces keep their existing attribute projection; adding a diagnostic field does
not make it public. Raw exceptions, prompts, tool content, SQL and parameters
must not be serialized into telemetry.

Reviewed operational failures retain their closed `errorClass`, `errorCode`,
HTTP status and origin. Their `errorMessage` is a fixed description of the
reviewed code, not the original exception message. Parallel session-title
generation and persistence have distinct reviewed classes/codes, so these
nonfatal sidecar failures no longer collapse to `OperationError`. Unknown
classes still collapse and unknown codes/messages are omitted. Caller-supplied
`errorMessage`, provider bodies, SQL and customer content remain excluded;
protected diagnostics below are the separate cause-investigation boundary.

Where each finished turn's wall time went (queue, startup, model inference,
provider and network time, tools, sandbox, waits and gaps) is stored per turn
in SQL and exported as metrics; see [turn timing profiles](turn-timing-profiles.md).

### Failed browser and computer operations

The API uses the receipt or HTTP refusal classification for both the operation
counter and the request log. A failed receipt can have HTTP status 200. Logs
carry the closed `interactionReason`, workspace and resource lookup hashes,
and, for a verified agent delegation, the caller's session and attempt hashes.
No locator, URL, page data, raw ID or credential is needed. See the
`opengeni_interaction_operations_total` entry in [deployment.md](deployment.md)
for matching a known session. These keys are never metric labels.

A person's laptop that is closed is offline, not broken, and a script can ask it
hundreds of times. So `OpenGeniInteractionOperationFailureRatio` doesn't count
every operation refused with `control_agent_offline`. The API also counts those in
`opengeni_interaction_offline_operations_total{resource,operation,machine_group}`,
where `machine_group` is `00` to `15`, a hash of the Connected Machine's ID, or
`other` for a cloud sandbox or a machine the error doesn't name. For each
operation, the alert leaves out the group with the most refusals, from both the
failures and the total, and counts all the others, with `other` always counted in
full. One machine can therefore never raise it, however many browsers and chats
use it, while several machines going offline together, or our own sandboxes, can.
Machines that share a group count as one (for two machines, 1 in 16). Every other
reason counts as before, also when only one browser fails.

### Managed email delivery failures

Every managed email that fails or has an unknown outcome logs one
`ManagedEmailDeliveryError` (`apps/api/src/auth/managed-email.ts`). It keeps
only `deliveryOutcome`, the bounded `deliveryErrorClass`, `emailKind`,
`emailProvider`, the provider's HTTP `status` and identifier-shaped
`providerErrorName`, for Resend the refused request field
(`providerErrorField`, only `to`, `from`, `subject`, `html`, `text`,
`reply_to`, `tags` or `scheduled_at`), the deployment's own `senderDomain` and
whether the sender is the built-in default (`builtInSender`). Recipients,
bodies, links, tokens, provider message text and the API key never cross the
boundary. A Resend 400 or 422 refusal of `to` has `deliveryErrorClass`
`recipient_refused`, and a provider 429 has `provider_throttled`, except
Resend's used-up daily or monthly quota, which keeps its own class
(`daily_quota_exceeded`, `monthly_quota_exceeded`). Resend and
SES (on AWS's own endpoints, including VPC interface endpoints, but not an
emulator) refuse reserved documentation and test domains (RFC 2606, RFC 6761)
without contacting the provider and log one warning, with
`reservedRecipientDomain: true` and without the address.
Operator-disabled delivery (`delivery_disabled`) is configured behaviour and is
not logged.

A signed-out password reset or verification email request, and an email
sign-up when verification is required, is answered before the account is
looked up and completed in the background
(`apps/api/src/auth/managed-auth-deferred-email.ts`), so its delivery failures
are logged after the HTTP request has completed. Each such request counts
once in
`opengeni_managed_auth_deferred_email_requests_total{endpoint,outcome}`
(`endpoint`: `request_password_reset`, `send_verification_email` or
`sign_up_email`;
`outcome`: `completed`, `failed` or `refused`). A `failed` send also logs
`Deferred managed auth email request failed`. A `refused` request (1,000 of
its endpoint already in flight in one API process) was answered 503
`EMAIL_REQUESTS_BUSY`
with `Retry-After: 5` before any lookup, and logs
`Deferred managed auth email request refused: too many in flight`. Both
warnings keep only `endpoint` and a bounded `errorClass`, never the address or
a link.
`failed` means the replayed request itself failed; an email the provider did
not deliver is logged by the transport as above and counts as `completed`.

### Temporal SDK logs

The worker process installs the Temporal Runtime with
`createTemporalSdkLogger`, and forwards Rust core records to it, so SDK worker,
activity and workflow records and `workflow.log` calls are written as ordinary
structured lines (one JSON object per line). Records below INFO are dropped, the
SDK default. Each record keeps only `sdkComponent`, the code-registered
`activity` and `workflowType` names, `attempt` and `durationMs`. Task tokens,
namespaces, task queues, workflow/run/activity identifiers, core fields and the
raw error never cross the boundary. A record that carries an error becomes
`TemporalSdkOperationError` / `temporal_sdk_failure_logged`. The message is kept
only when it is one of the SDK's reviewed constant messages or comes from
Opengeni workflow code. Anything else, including SDK messages that interpolate
exception text and core messages, is published as `Temporal SDK log record`.

## Context and timing

`withTraceContext` scopes identity through asynchronous calls. `startSpan`
inherits that identity and exports `parentSpanId`; explicitly passing
`parent: null` starts an independent root. The context contains only validated
nonzero trace/span IDs and optional W3C trace flags, not baggage or customer attributes. Links are limited
to eight validated identities. `parseTraceparent` follows W3C Trace Context
level 1 (lowercase hex, no version `ff`, no all-zero IDs, repeated headers
rejected); parsing never makes remote context a parent by itself.

Physical worker attempts establish isolated roots. Each API request span
(kind SERVER) reads the request's `traceparent` header:

- By default a valid header becomes a span link and the request starts its own
  trace. An untrusted client therefore cannot choose Opengeni's trace ID, join
  an unrelated trace or grow one without bound, while a trace viewer can still
  follow the link to the caller's span.
- With `OPENGENI_OBSERVABILITY_TRUST_INCOMING_TRACE_CONTEXT=true` the request
  span is the caller's child, in the caller's trace. Use it only when every
  client that can reach the API is trusted, such as a backend that embeds
  Opengeni or a trusted edge that strips client headers.
- A missing, malformed or repeated header starts a plain root. `tracestate`
  and baggage are never read.

### Child spans under API requests

An API request span is started with a child-span budget (256 spans per
request, exported only when an OTLP endpoint is configured). Code running
while the request is served records children through `startChildSpan`; outside
such a scope (workers, background loops) it records nothing and costs only an
async-local lookup. The budget stops at the request span's end, and a request
that spends it exports `opengeni.child_spans_dropped` instead of more spans.

- Database: one CLIENT span per statement, named from the statement's shape
  (`SELECT sessions`, `SELECT list_stalled_recording_work_v1`), with
  `db.system.name`, `db.operation.name`, `db.collection.name`, the returned row
  count and, on failure, the SQLSTATE in `db.response.status_code`. Each
  transaction or savepoint is a `db transaction` / `db savepoint` span over
  its statements, so time spent waiting for a pooled connection shows as the
  gap before its first statement. SQL text, bound parameters, rows and error
  messages are never recorded (`packages/db/src/database-spans.ts`).
- Outbound HTTP: the standalone API process wraps its global `fetch`; each call
  is an `HTTP <METHOD>` CLIENT span with the method and response status only,
  never the URL, host, headers or body. The wrapper is transparent (same
  arguments, same response, called synchronously), and code that admits only a
  specific fetch, such as the administered usage reads' native-fetch check
  (`packages/db/src/usage-read-transport.ts`), must compare
  `tracedFetchTarget(fetchImpl)`, never the wrapper itself.
- Clients: the API's object storage and workflow clients are wrapped with
  `traceClientCalls`, so each call is a `<client> <method>` CLIENT span
  (`object_storage getFileBytes`, `temporal wakeSessionWorkflow`) with work
  inside it nested beneath.

Telemetry export itself always runs outside any trace, so exporting spans
never records more spans.

Model-call, MCP-tool-call and startup-phase measurements export child spans
under the physical attempt. Completed duration measurements are siblings, not
claims that one completed operation caused another. Existing first-startup
phase deduplication is unchanged; model-call and MCP timing are per invocation.

### MCP execution phases

API and worker roots install a host-owned `withMcpTelemetry` scope. The shared
gateway, native credential broker, MCP transport and worker persistence paths
emit live `mcp.phase.<phase>` spans and
`opengeni_mcp_phase_duration_seconds{phase,outcome}` histograms. Durations use
`performance.now()`; wall-clock span timestamps are only for trace placement.
Phases are **inclusive and non-additive**:

- `gateway_policy`: catalog, input validation, approval and preparation;
  `preflight`, `lifecycle_prepare`, `lifecycle_begin`, `lifecycle_complete` and
  `provider_authorization` expose the existing nested boundaries. Preflight can
  include approval wait; it is not provider execution.
- `credential_resolution`: native credential acquisition; `oauth_refresh` is
  the physical token exchange, while `oauth_wait` is refresh-lock or shared
  in-flight refresh waiting. These do not invent another credential lookup.
- `client_setup`: physical MCP connection setup, including negotiation.
- `execution`: the prepared gateway executor, output validation and settlement.
- `network_headers`: destination policy/DNS/pinning and fetch through response
  headers. It is not a pure socket or provider-processing measurement.
- `network_body`: response-body consumption through EOF, cancellation or error.
  A persistent SSE stream may outlive a tool call; never use its duration as
  tool completion or sum it with the inclusive execution phase.
- `event_persistence`: Codemode created/output persistence and publication, or
  the model tool-output batcher's durable push. Model history reconciliation and
  pending-call-ledger cleanup remain outside this interval.

Spans carry an opaque `mcpCallKey` derived from host scope plus the existing
source-call/operation identity. Physical attempt replacement changes the scope;
physical requests within a call carry a one-based `attempt` index (not the
session's execution-attempt number). Setup requests without a call have no call
key. No IDs become metric labels. Prepared execution and external dispatcher
callbacks retain diagnostic context without retaining or substituting authority.

The guarded MCP transport sends the live host span's W3C `traceparent`, retaining
host trace flags (legacy contexts without flags retain `01`). It does not adopt
caller-supplied trace headers, forward baggage/tracestate, or change credential
header replacement semantics. A provider can parent its own server span to this
header; tracing is never an authorization or idempotency signal. No new request,
retry, catalog disclosure, per-token event, argument, result, URL or secret is
introduced by this instrumentation.

Completed, rejected, failed and cancelled phase observations are not sampled by
this code, including under a host `00` trace flag. Export remains the bounded,
best-effort mechanism below; an unsampled observation is not a delivery guarantee
or durable receipt. Missing setup, queue, history or exporter evidence must not
be presented as a measured provider delay.

Periodic capture cadence uses a durable attempt clock,
not only the last successful archive: a failed provider call releases its exact
admission gate but cannot immediately start another periodic capture on the next
heartbeat. The configured interval is a start-to-start cadence, not a maximum
recovery-point age. Forced finalization/recovery bypasses this cadence only; all
ownership, active-capture and possible-writer fences still apply.

Snapshot failure diagnostics preserve a closed provider
error name, numeric gRPC code (only for a typed ClientError), numeric HTTP status,
and boolean retryability from the SDK wrapper's structured details. They do not
log provider messages, request identifiers, response bodies or free-form causes.
Missing classification means unknown, not a timeout or a retryable failure.

Workspace capture admission is measured on every routed operation, including
operations after startup. `opengeni_sandbox_capture_wait_duration_seconds`
separates durable admission and provider capture gates using closed `stage`
labels. The matching `sandbox.capture_wait.admission` and
`sandbox.capture_wait.provider` spans carry only bounded backend/outcome values.
Wait observations do not increment physical provider-operation counters.
`opengeni_workspace_capture_duration_seconds` and `worker.workspace_capture`
measure physical warm capture/publication through gate cleanup, including late
settlement after the initiating caller times out. Capture/publication failure or
fenced publication is not reported as successful. Collector deployments must
retain these exact names to preserve attribution. The turn-end logical revision
capture (`opengeni_workspace_capture_total{result}`) reports its committed
duration as the unlabeled
`opengeni_workspace_capture_revision_duration_seconds`; it must never reuse the
physical histogram name, because one metric name has exactly one label set in a
process registry.
Its failure log (`workspace capture failed — stage=… reason=… durationMs=…
phases=…`) and, for a capture that finished without error after 30 seconds or
more, the `workspace capture slow — result=… durationMs=… phases=…` log list
the wall time of each sub-read and write by fixed phase name (`git_status`,
`working_diff`, `branch_diff`, `file_read`, `tree_index`, uploads,
`database_commit` and so on). `result` is the same bounded value counted in
`opengeni_workspace_capture_total{result}`. A phase that ran more than once
adds its call count and longest call (`file_read=5300ms/42max2100ms`), and a
phase still in flight is marked `(running)`, such as the read that held a
capture to its deadline. The working and branch diffs run concurrently, so
their times overlap. These lines and the `workspace capture degraded — … reason=…`
line then add content-free diagnostics: `host[…]` with the box's pressure
stall averages (`cpuSome10`, `ioSome10`, `memorySome10`, …), `memAvailableMiB`,
`load1`, `load5` and `cpus` when the capture started (`host[unavailable]` where
`/proc` does not expose them), `discovery=ok` or the bounded discovery degraded
reason, and per repository, by position (`repo1[…]`; the first 8 and the 8
slowest of the rest, then `repos+Nmore`), which index status read
(`index=user`; `index=private` when another Git process held the index lock and
status and the diffs shared a private copy; or why no copy was made under a
held lock, such as `split_index`) and Git's own trace timings: `statusRead`, `statusRefresh`, `statusWorktrees`,
`statusIndex` and `statusUntracked`, whether status saved its refresh
(`statusIndexWritten`), and `tracked`, `changed` and `untracked` counts. A capture that failed at its
deadline logs a second `workspace capture reads settled after its deadline`
line once the reads that held it finish, with their final timings. The lists
carry only durations, counts and fixed labels, never paths, refs or content.
`opengeni_workspace_archive_object_bytes_total{backend,purpose}` counts
workspace archive bytes moved to or from object storage (`upload`,
`upload_readback`, `reuse_verify`, `restore`; `backend` is the storage
backend), and `opengeni_workspace_capture_transfer_bytes{backend,operation,direction}`
observes once per drain or warm-checkpoint capture how many bytes it read from
the box and wrote to and read from object storage (see
[workspace archive storage](workspace-archive-storage.md)).

Agent steps are split by phase. `opengeni_agent_step_phase_seconds{tools,phase}`
covers one step, from a model response's end to the next request's provider
dispatch, in exclusive phases that add up to `total`: `response_processing`,
`catalog_wait` (resolving called tools the request did not list, which can wait
for the remote tool catalog),
`call_durability` (the gate that makes the response's tool calls durable),
`tool_wait`, `tool_execution`, `after_tools` and `pre_dispatch`. `tools` is
`none`, `shell`, `apply_patch`, `other` or `mixed`.
`opengeni_agent_tool_call_phase_seconds{family,phase}` splits each tool call into
`wait`, `run`, the routed sandbox phases inside the run (`sandbox_route`,
`sandbox_snapshot_wait`, `sandbox_admission`, `sandbox_provider`,
`sandbox_settlement`, `sandbox_other`, each summed per operation, so
overlapping operations can add up to more than the run; an operation run by
another routed operation counts as part of it), `wrapper` (the run minus the
time in which any of its routed operations was running), `sibling_wait` (its end
to the step's last tool end) and `output_persistence`. One call carries one
`family`, the same as `opengeni_agent_tool_calls_total`.
`opengeni_sandbox_routed_operation_phase_seconds{backend,op,outcome,phase}`
splits every routed sandbox operation the same way, including stdin and reads
of a running process (`writeStdin`); `backend` and `op` use the closed sets of
`opengeni_sandbox_operation_duration_seconds`, so the two join. None of these
carries an identifier.

`opengeni_workspace_capture_skipped_total{backend,reason}` counts warm
checkpoint attempts that could not start, by a closed reason (the capture-claim
refusal such as `holder_in_progress` or `mutation_in_progress`, `lease_not_warm`,
`capture_policy`, `no_persist_primitive`). A blocked checkpoint is retried on
every turn heartbeat, so a sustained blocker increments it repeatedly. An attempt
that is not due yet or whose archive already covers the current generation is not
counted.

`opengeni_sandbox_setup_operation_duration_seconds{backend,op,purpose,outcome}`
times platform setup operations on the raw provider session. A read-only probe
(`listDir`, `readFile`, `pathExists`) whose provider proves the path absent, such
as repository skill discovery listing a missing `.agents/skills`, is
`outcome="not_found"`, the same label the routed per-operation metric uses; only
other errors are `failed`. `opengeni_repository_skill_discovery_failures_total{backend,error_class,handling}`
counts failed discovery runs by a closed error class; `handling` is `degraded` or
`unreachable` when the turn continued without repository skills and `propagated`
when the error reached turn recovery. A single skipped search path or skill
folder does not fail the run; it counts once in
`opengeni_repository_skill_entries_skipped_total{backend,error_class}` (entries,
not runs) and is logged as `Repository skill skipped` with its `reason` (a
symlinked search path whose sibling search path is indexed is not shown to the
model and logs `Repository skill folder skipped`). The `not_found` rule is
shared with the routed metric and applies to every setup `purpose`; for
purposes other than `repository_skills` a miss may still matter to its caller.

The routed metric, `opengeni_sandbox_operations_total{backend,op,outcome}`, also
has `outcome="rejected"`: the caller asked for something that cannot be done, and
the sandbox did not fail. That is a file path the SDK or the box refused, or an
edit (`editor.createFile`, `editor.updateFile`, `editor.deleteFile`) whose patch
does not fit the file, whose target file is missing, or that creates a file that
already exists. Like `not_found`, it counts in neither side of the failure-ratio
alert. Only typed or coded answers count, never message text, so a timeout, a
lost connection, a permission error or a vanished sandbox stays `failed`. So does
a missing edit target where the provider's answer could also mean a vanished
sandbox (Blaxel, Cloudflare, Runloop, Vercel) or is only command output (an edit
run as another user on a remote provider).

`opengeni_sandbox_checkpoint_staleness{kind}` (`dirty`, `stale_4h`,
`stale_12h`) and `opengeni_sandbox_checkpoint_age_max_seconds` are a fresh,
content-free reaper inventory (`opengeni_private.sandbox_checkpoint_staleness()`,
migrations 0672 and 0683) of live Modal sandboxes with a write their last
checkpoint did not capture: a mutation admission on that exact box newer than
the archive generation, any captured write that is still open or settled
after the checkpoint (a background command the checkpoint ran around), or a
viewer or interaction (a desktop or terminal tab, a browser or computer
controller) attached now or since the last capture that did not run around one
(`untracked_writer_since`), which can write without an admission. A generation
bump with no write behind it, such as a fresh or restored box or a capture that
published one generation behind, does not count on its own. Age runs from the
first uncaptured write, or for a writer from the later of the checkpoint and its
first attach, clamped to the box's creation. `OpenGeniSandboxCheckpointStale` warns when any box has held such a
write for more than 12 hours, half the default provider lifetime: an unplanned
provider loss would lose it. Boxes kept warm between turns by a tab, a
controller or a background command (supervised or not, migration 0685) are
checkpointed by the idle checkpoint sweep (migration 0680).

To find the leases behind the alert, run this as a role that bypasses row-level
security (a superuser or a `BYPASSRLS` role); under forced row-level security an
ordinary role silently sees no rows. It ages boxes the way the inventory does,
checking every captured write for a settlement after the checkpoint:

```sql
with live as (
  select lease.id, lease.workspace_id, lease.sandbox_group_id, lease.liveness,
    lease.instance_id,
    coalesce(lease.archive_generation, 0) as archived_generation,
    coalesce(lease.provider_created_at, lease.created_at) as box_created_at,
    opengeni_private.sandbox_checkpoint_staleness_at(
      lease.resume_state #>> '{sessionState,workspaceArchiveAt}') as checkpoint_at,
    (select min(holder.created_at) from sandbox_lease_holders holder
      where holder.lease_id = lease.id
        and holder.kind in ('viewer', 'interaction')) as writer_attached_at,
    lease.untracked_writer_since
  from sandbox_leases lease
  where lease.backend = 'modal' and lease.liveness in ('warm', 'draining')
    and lease.instance_id is not null
), evidence as (
  select live.id, live.workspace_id, live.sandbox_group_id, live.liveness,
    live.box_created_at, live.checkpoint_at,
    least(live.untracked_writer_since, live.writer_attached_at) as writer_since,
    min(admission.admitted_at) filter (
      where admission.workspace_generation > live.archived_generation
    ) as newer_write_at,
    bool_or(admission.workspace_generation <= live.archived_generation
      and (admission.settled_at is null
        or admission.settled_at > live.checkpoint_at)) as spanning_write
  from live
  left join sandbox_workspace_mutation_admissions admission
    on admission.lease_id = live.id
   and admission.provider_instance_id = live.instance_id
  group by live.id, live.workspace_id, live.sandbox_group_id, live.liveness,
    live.box_created_at, live.checkpoint_at, live.untracked_writer_since,
    live.writer_attached_at
)
select id, workspace_id, sandbox_group_id, liveness,
  greatest(
    least(newer_write_at,
      case when spanning_write then coalesce(checkpoint_at, box_created_at) end,
      case when writer_since is not null then greatest(writer_since,
        coalesce(checkpoint_at, box_created_at)) end),
    box_created_at) as unsaved_since
from evidence
where newer_write_at is not null or spanning_write or writer_since is not null
order by unsaved_since
limit 20;
```

Consistent workspace capture intentionally fences new writing operations; a
shell command is conservatively a potential writer even when its text looks
read-only. Capture waits must not be removed by bypassing that fence or by
disabling recovery snapshots. The one deliberate exception is an already-running
retained background command under a point-in-time (Modal native) capture: warm
checkpoints run around it and record the archive one generation behind the
workspace (see `docs/run-lifecycle.md`). Compare gate wait and physical capture duration
before changing capture strategy; filesystem and directory-only persistence
have different recovery semantics.

API Send, Steer and composer-submit emit `api.turn.admitted` only after successful
non-replayed admission. This real anchor span links to the HTTP request. Its
identity uses SHA-256 of `opengeni:accepted-event-trace:v1\0` plus the lowercase
server-generated, persisted event UUID: first 32 hex characters for trace ID,
next 16 for span ID. The worker loads the same durable trigger after claim and
links its physical-attempt span to that exact anchor. Retry attempts keep
independent roots linked to the original admission; they never manufacture a
parent relationship or republish the API anchor. Raw event IDs are not exported.

This is explicit causal linkage, not a continuous parent chain through Temporal.
No workflow payload, replay command, schema, or admission transaction changes.
Public traceparent headers and client idempotency keys cannot select the anchor.
Rejected/rolled-back admissions and replay responses do not mint anchors.
Non-API origins (including internal user-message producers), approval resumes,
and telemetry emitted before a trigger can be loaded do not yet have this full
link path. Export drops/sampling or process death between commit and observation
can leave a link without a retained target; links are best-effort observability,
never durable execution truth or proof an admission did not happen.

## Bounded export

OTLP trace and protected-diagnostic resources share `service.name`,
`deployment.environment`, `opengeni.component`, and an opaque UUID
`service.instance.id`. The instance ID is generated once when the observability
module loads, reused by observers in that runtime, and regenerated in a new
process. It contains no host, pod, user, session, or workspace identity and is
not a metric label. Call-site span attributes cannot override resource identity.

When configured and nonempty, `opengeni.deployment_revision` carries the existing
deployment revision setting on both resources. It is a bounded operator-supplied
label, not independently attested binary provenance or `service.version`.
Missing or empty revisions are omitted rather than invented by the exporter.
Consumers must retain resource attributes to distinguish rollouts and runtime
instances; the Collector must not stamp old queued spans with the current
deployment's revision.

Public traces use OTLP HTTP JSON at the existing endpoint plus `/v1/traces`.
Each observer batches up to 32 spans, with eight queued batches and one active
request; one additional partial batch can be held. Excess batches are dropped.
Transport failures receive at most three attempts with 25/50 ms backoff. The
built-in fetch has a one-second deadline. A custom exporter that never settles
holds one active slot; it does not cause detached overlapping retries.

`flush()` drains both lanes best-effort for one second by default, with a hard
five-second caller-configurable maximum. It cannot guarantee delivery on process
kill or exporter outage. `opengeni_telemetry_exports_total{outcome}` records
exported, retried, failed and dropped **batches**. No IDs become metric labels.

## Sites

Site speed is measured at each hop, with labels from closed sets only (Site
operation ids such as `data.read` or `sql.run`, `tools.<method>`, the API's
own Site routes, gateway route names, or `other`); hosts, Sites, workspaces
and viewers never become labels.

- `opengeni_site_runtime_request_duration_seconds{op,status_class}`: the API's
  time for each gateway-signed `/v1/site-runtime` request. (The generic HTTP
  histogram keeps one route label for all of them.) Responses carry
  `Server-Timing: auth;dur=…, app;dur=…`, and the gateway appends
  `upstream;dur=…`.
- `opengeni_site_db_operation_duration_seconds{operation,outcome}`: the API's
  round trip to a Site's SQL Durable Object (the object adds `Server-Timing:
  db`).
- `opengeni_site_client_timing_seconds{kind,op,outcome}`: sampled
  measurements the gateway reports in batches (no request per beacon):
  `gateway` (its own handling, by route), and from the viewer's page
  `app_load`, `first_data` and `bridge` (one bridge call, by operation).

## Web client errors

The public, anonymous `POST /v1/client-errors` route counts browser failures in
`opengeni_client_errors_total{kind}` (`route_error`, `unhandled_rejection`,
`window_error`, `chunk_load`) and refusals in
`opengeni_client_error_reports_rejected_total{reason,kind}`; both are published
at zero on API start. `reason` is `invalid`, `too_large`, `origin` or
`rate_limited`. A `rate_limited` refusal keeps the report's `kind`, so accepted
plus rate-limited is the true per-kind arrival rate while a bucket is empty; the
other reasons use `kind="unknown"` because the report was not read or not valid.
The strict body is the kind, a route pattern, a bundle revision and optional
error diagnostics (`error.name`, `error.message`, `error.stack`,
`error.componentStack`), under 20 KiB; the limit is enforced on the streamed
body, so a chunked request is refused at 20 KiB instead of being buffered, and
the generic request-body ceiling does not apply to this exact route. The wire
grammar, the scrubbing and the per-field bounds (name 128 bytes, message 1 KiB,
stack and component stack 4 KiB) are shared by the browser, the route and the
log projection through `@opengeni/contracts/client-error-report`.

A request whose `Origin` header is present but is not one of the deployment's
own web origins (the CORS allowlist, `OPENGENI_PUBLIC_BASE_URL` or
`OPENGENI_WEB_BASE_URL`) is refused as `origin`, so a foreign page cannot spend
the budget through its visitors' browsers. Admission is a per-kind token bucket
in each API process (burst 30, then one every two seconds), so a hostile or
looping client cannot inflate the counter or the log without bound. Each
accepted report writes one `Web client error reported` warning whose public
fields are `surface`, `reason` (the kind), and the grammar-validated opaque
`clientRoute` and `clientRevision`, plus the error diagnostics as
`clientErrorName`, `clientErrorMessage`, `clientErrorStack` and
`clientComponentStack`.

The diagnostics are the one deliberate free-text exception to the public log
projection, so that a crash report says why a page failed and not only where.
They are error text, which can occasionally quote user content. The route
re-applies the shared projection to every report: URL query strings and
fragments are removed (except on React's error-decoder links, whose query holds
only the error's arguments), authorization values, JWTs, well-known API token
formats, `token=`/`password:`-style assignment values and long opaque
letter-and-digit strings become `[redacted]`, control characters are removed,
and each field is cut to its bound. The log projection then admits these four
names only when the value is already exactly what that projection produces, so
raw text passed under them by any other caller is omitted. Structured stdout
logs carry each field in full; OTLP log export cuts every string attribute to
512 bytes, as for all attributes. The route is anonymous, so treat the text as
untrusted input when reading it.

The route is anonymous and a non-browser client can omit or forge `Origin`, so
the counter can be spoofed up to the admission ceiling (about 43,000 reports per
kind per API process per day). Alert on rates and on ratios such as
`route_error` against HTTP request volume, not on absolute counts, and read a
rising `rate_limited` series as either a real incident or abuse. See
`apps/web/docs/browser-analytics.md` for the browser side, the `chunk_load`
semantics and the coverage limits.

## Unclassified API errors

An API request that fails with an internal error no route mapped to a response
(status 500, `errorCode` `internal_error`, not an `ApiHttpError` or
`HTTPException`) adds `causeMessage` to its `HTTP request failed` line: the
message of the first error under any response wrapper, or for a query-builder
error the database error under it (never the query or its parameters). This is
the second deliberate free-text exception, so that an unexpected 500 says why
and not only `causeName: Error`. The message gets the same scrubbing and 1 KiB
bound as a web client error message, and the log projection admits
`causeMessage` only on `internal_error` HTTP lines whose value is already
exactly that projection. It is server-log only: the response, metrics and
failure diagnostics are unchanged.

### Web client failure and health signals

The same route admits closed operational signals, discriminated by a `signal`
field. A body without `signal` is an error report as above; an older API refuses
a signal body as `invalid`, so the extension is backward compatible.

| `signal`                 | Series                                                               | Labels (closed values)                                                                                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `request_failure`        | `opengeni_client_request_failures_total` (counter)                   | `action`: `create_session`, `send_message` (includes sends the server queues), `steer_message`, `composer_submit`, `retry_turn`, `connect_integration`, `connect_model`, `checkout_start`; `reason`: `network`, `timeout`, `offline` |
| `stream`                 | `opengeni_client_stream_events_total` (counter)                      | `stream`: `session`, `workspace`; `event`: `reconnect`, `reconnect_exhausted`, `long_disconnect`                                                                                                                                     |
| `web_vital`              | `opengeni_client_web_vital` (histogram: `_bucket`, `_sum`, `_count`) | `metric`: `lcp`, `inp`, `ttfb` (seconds), `cls` (unitless score); `page`: the closed journey page label (`sessions`, `home`, `other`, ...)                                                                                           |
| `desktop_bridge_missing` | `opengeni_client_desktop_bridge_missing_total` (counter)             | `platform`: `macos`, `windows`, `linux`                                                                                                                                                                                              |

The counters are published at zero for every label value on API start, and a
rate-limited signal is counted in
`opengeni_client_error_reports_rejected_total{reason="rate_limited",kind=<signal>}`.
Request-failure and stream signals use the same token-bucket bounds as the
error kinds (burst 30, then one every two seconds per process) in separate
buckets, one per request action and per stream event, so a burst of one signal
never spends the error budget. Web vitals arrive from every sampled page load,
so each vital metric has a larger dedicated bucket (burst 1,200, then 20 a
second per process). The browser sends vitals for 25% of page loads by default
(`VITE_OPENGENI_WEB_VITALS_SAMPLE_RATE`), so multiply
`opengeni_client_web_vital_count` by `1 / rate` to estimate page loads; quantiles
need no scaling. A request failure and a degraded stream (`reconnect_exhausted`
or `long_disconnect`) write one warning (`Web client request failed before a
response` / `Web client live stream degraded`) with `surface`, `op` (the action
or stream), `reason`, `clientRoute` and `clientRevision`; reconnects and vitals
do not log. Histogram buckets cover the published thresholds: CLS 0.1/0.25, INP
0.2/0.5 s, TTFB 0.8/1.8 s, LCP 2.5/4 s.

`desktop_bridge_missing` is sent at most once per page load when the page runs
in the Opengeni desktop app's own window (its user agent says
`Opengeni/<version> … Electron/…`, with no opener and no frame) but the shell's
preload bridge (`window.opengeniDesktop`) is missing. The page then takes its
desktop layout from the user agent, but desktop features that need the bridge
are off. It uses the failure-signal bucket for its platform and writes one
`Desktop app page without the shell bridge` warning with `surface: "desktop"`,
`op` (the platform), `reason: "bridge_missing"`, `clientAppVersion` (the app
version from the user agent, or `unknown`; never a metric label),
`clientRoute` and `clientRevision`. Any non-zero rate is worth a look: read the
log's versions and routes to see which builds and views lose the bridge.

Automated browsers (`navigator.webdriver`) do not send signals. Useful ratios: `opengeni_client_request_failures_total` against the matching
HTTP request rate for that route, `long_disconnect` per active session view, and
p75 of each vital per page from the histogram. Every series is a lower bound for
the same reasons as the error counter.

## Analytics consent

The public, anonymous `POST /v1/analytics-consent` route counts answers to the
web console's optional-analytics banner in
`opengeni_analytics_consent_total{decision}` (`granted` or `denied`) and
refusals in `opengeni_analytics_consent_reports_rejected_total{reason}`
(`invalid`, `too_large`, `origin`, `rate_limited`); every series is published
at zero on API start. The strict body is only the decision, under 128 bytes,
enforced on the streamed body. It carries no identifier, URL or cookie (the
browser sends it with `credentials: "omit"`), and the route writes no log line.
The wire grammar is shared through `@opengeni/contracts/analytics-consent-report`.

The browser reports a banner answer only when it changes the stored choice, so
re-confirming from Account preferences is not counted again and the counter is a
count of decisions, not of people. The same `Origin` rule as the error beacon
applies, and admission is a per-decision token bucket in each API process
(burst 60, then one per second). Read it as a ratio: the `denied` share is the
part of the answering audience that the consent-gated providers never see.
People who ignore the banner are missed by both PostHog and this counter, so
compare PostHog's consented sign-ins with the server `sign_in` counter for the
full gap. See `apps/web/docs/browser-analytics.md`.

## Protected diagnostics

Set `OPENGENI_OBSERVABILITY_DIAGNOSTICS_ENDPOINT` only to an operator-controlled,
access-restricted OTLP logs receiver. The application adds `/v1/logs`. Optional
`OPENGENI_OBSERVABILITY_DIAGNOSTICS_HEADERS` are separate from public exporter
headers. There is no default endpoint, public OTLP fallback, or stdout fallback.
Operators must configure restricted storage, access controls, retention,
encryption in transit, and query-back verification before claiming retention.
Ordinary public logs are not a substitute for this protected receiver.

The OTLP scope is `@opengeni/observability/diagnostics`, version `1`. Log bodies
contain JSON with schema `opengeni.failure-diagnostic.v1`: a generated diagnostic
UUID, closed code/stage/retry decision, reviewed constraint names, SQLSTATE,
bounded contract event types, exact UUID attempt/session/turn/process correlation and
the 40-hex deployment revision when configured. IDs belong in restricted log
bodies, never indexed metric labels. Unknown constraints and invalid IDs are
omitted. Source failure classification and retries remain owned by the DB layer.

Retained-command proof writes use `sandbox_retained_processes.proof`. Typed
ownership-fence failures have code `retained_process_fenced`; database failures
retain SQLSTATE and reviewed proof/claim/settlement constraint names. Other
failures use `retained_process_proof_failed`. The public warning carries only the
diagnostic UUID. Inspect the protected cause location before treating a warning
as a persistent defect: a concurrent owner may already have settled the process.
This instrumentation neither releases claims nor changes retry or settlement.

Retained-command settlement failures use `sandbox_retained_processes.settlement`
(`retained_process_fenced`, a database code, or `retained_process_settlement_failed`),
and per-sandbox drain failures use `sandbox_leases.drain` (`sandbox_drain_failed` or
a database code). Their public warnings (`errorClass` `SandboxReaperOperationError`)
carry the diagnostic UUID as `correlationId`, the hashed `sandboxLeaseKey`, lease
epoch and backend, the cause's reviewed `causeName`, `causeFenceCode` (the closed
`SandboxWorkspaceMutationFencedError` code) and `causeSqlState`, and `causeFingerprint`,
a one-way hash of the cause message that `bun run scripts/resolve-rejection-fingerprint.ts`
maps back to the source literal (a database cause has `causeSqlState` instead). A
message built from a template literal does not resolve; follow `correlationId` to
the protected diagnostic instead. Never message text or raw identifiers.

Original causes are inspected before generic public error projection. At most
four causes and 32 frames per cause are retained. **Raw stack text and messages
are not retained**: even filenames/functions may contain secrets. Frames retain
SHA-256 source-location fingerprints and original line/column numbers, with a
closed error-kind vocabulary. Reviewed exact repository/bundle source paths in
`DIAGNOSTIC_SOURCE_FILES` additionally retain their relative `source` name;
arbitrary host prefixes, unknown files and function names are never copied.
Unknown frames remain hash-only, not a readable original stack. Nested
`PostgresError.where` retains only function names in
`DIAGNOSTIC_POSTGRES_FUNCTIONS` and numeric line numbers, at most eight contexts.
All SQL statements, arguments and free-form context remain excluded. The exact
`session_attempts.claim` stage supports diagnostics before admission settlement.
Expand these registries only by reviewed source changes, not regex redaction.
Property getters, `toJSON`, driver detail and arbitrary exception fields are
never invoked or copied. Original Error objects remain unmodified.

The independent diagnostic lane holds at most 256 queued records and one active
request. `opengeni_diagnostic_exports_total{outcome}` reports export outcomes and
`disabled` captures when no protected endpoint is configured. Fatal API capture
occurs before bounded flush and required exit(1). Session-event persistence
capture occurs before failure-settlement DB recovery work, so a second DB error
cannot prevent its enqueue. The fatal process log line, including the startup
fallback and deployments without an exporter, includes the same correlation ID,
the top-level cause's reviewed class and code and up to three reviewed
`source:line:column` locations. Unknown codes, files, function names, and raw
stack text are not copied. In a bundled API, split chunks are recognized only
if present beside the process entrypoint at startup. Non-Error rejections
retain only their value kind.


### Platform versus customer-provider failures

`opengeni_turns_total`, `opengeni_model_calls_total`, and the canonical startup
milestone histogram carry bounded `failure_origin` values: `none`, `platform`,
and `customer_provider`; the turn and startup milestone series also carry
`customer_plan` and `customer_tool_server`.
Platform includes unclassified failures: missing
labels from older workers also remain in platform alerts during rolling updates.

`customer_plan` is a turn that failed because the organization's own plan
refused a sandbox (`sandbox_compute_unavailable` or `sandbox_card_required`:
no paid plan or credit, a card to verify, or the Free plan's daily box time
spent), whoever pays for the model. Shared unpaid capacity
(`sandbox_capacity_unpaid_busy`) stays platform.

`customer_tool_server` is a turn that failed because a required tool (MCP)
server the customer attached, not one Opengeni runs, could not be set up: its
connect or setup tool list failed, including after the turn's bounded setup
retries. Customer provider and plan attribution take precedence. Which servers
are the customer's is the MCP `origin` label below. When several servers fail
setup together and any of them is ours, the turn stays ours. A bounded setup
retry caused by a customer's server counts as
`opengeni_turn_recoveries_total{cause="customer_tool_server"}`, which
`OpenGeniTurnRecoveryRatioHigh` excludes.

A failed turn's `turn.failed.failureOrigin`, and the managed analytics export
of it, use the same attribution as `opengeni_turns_total`, including
`customer_tool_server`: the worker computes it once per settlement.

`provider_stream_failed` is a turn whose model provider answered (HTTP
success, a first event other than the start marker) and then ended its stream
with an error, before its terminal response, that nothing more specific
classified. It is `customer_provider` on a provider the customer connects and
pays for and `platform` on a deployment-paid one. An error the provider itself
labels a rejected request (`invalid_request`, `bad_request`, a context length)
keeps its uncoded platform record, since our request's shape can cause it.
A Chat Completions stream error whose closed code or type names a server fault
is retried first. When the retries run out it is `provider_unavailable` with
`providerErrorCode` / `providerErrorType`, attributed the same way.
Each such failure on the generic model route logs one content-free warning,
`model stream failed after first byte`, with the attempt's `correlationId`,
`provider`, `providerKind`, `model`, `durationMs`, `msAfterFirstByte`,
`failureCode`, `providerErrorClass`, `providerErrorCode`, `providerErrorType`
and `providerStatus` when present; never the message or the request.

### Tool catalog limits

`OpenGeniToolCatalogLimitReached` warns on the first observed loss, even if
the turn succeeds. `opengeni_tool_catalog_limit_last_timestamp_seconds` holds
the latest event time; the rule retains a scraped event across pod replacement
and expires ten minutes after the last hit. `opengeni_tool_catalog_limits_total`
counts affected admissions once per reason, not omitted tools. Both use only
`outcome` (`trimmed` or `rejected`) and `reason` in addition to service labels.

For a response limit, check page size. For a definition, list or aggregate
limit, check individual schemas, each server's list and the combined allowance
in that order. Check selected server count for `server_selection_limit` and
the final gateway catalog (including paths and metadata) for `catalog_*`.
Look for `tool_catalog_degraded` in worker logs; strict discovery can reject
the entire list in the API instead. Recheck missing tools with the original
permissions. A name collision or invalid definition is not a capacity hit.

### Lost tool lists

`opengeni_mcp_tool_list_failures_total{reason,origin}` counts MCP servers that
connected but whose whole tool list was unavailable, at most once per server and
turn attempt, required servers included. `reason` is one of `auth_needed`,
`destination_blocked`, `too_large`, `timeout`, `unreachable`, `invalid_result`,
`server_error` or `other`; a list that fails after its first page can count as
`other`, because the Agents SDK drops the cause. `origin` is `platform` or
`customer`. A failure to connect is `mcp_connect_failed`, not a lost list.

Each count has one `mcp tool list unavailable` log line with `reason`,
`mcpServerOrigin`, `mcpServerKey` and `turnKey`. Both keys are one-way hashes and
never metric labels. `turnKey` is the same for every attempt of one turn;
`mcpServerKey` is the same on every turn for one server in one workspace. The turns
a server affected are the distinct `turnKey` values within its `mcpServerKey`.
Neither signal names the server, connection or person.

Two related warnings do not mean a lost list: `mcp_tools_list_malformed_tools`
(some entries were left out; counts only) and error code `mcp_tool_name_overlap`
(Google Drive now lists a name Opengeni also defines, and Opengeni's was kept).

### Model answers without a finish reason

`opengeni_model_call_missing_finish_reason_total{stream,output}` counts Chat
Completions API answers whose provider never said why they ended. Only
providers that use the Chat Completions format are counted. Such an answer is
still returned with `finish_reason: "stop"`, so it may have been cut off.
`stream` is `true` or `false`; `output` is `text` or `empty`. The count names no
model, provider or customer. Chat turns and titles are not counted.

### Our tool servers versus customers'

`opengeni_mcp_lifecycle_operations_total`,
`opengeni_mcp_lifecycle_operation_duration_seconds`,
`opengeni_mcp_tool_calls_total` and `opengeni_mcp_tool_call_duration_seconds`
carry a closed `origin` label (`MCP_SERVER_ORIGINS` in
`packages/runtime/src/metrics.ts`): `customer` for a remote server a customer
attached by its URL (a session's API `mcpServers`, or a workspace,
organization or plugin connector) without our connection broker in its path,
and `platform` for everything else: Opengeni's own first-party servers,
in-process connector bridges and API integrations, Codex Apps, any server
reached through our connection broker (`connectionRef`, where a broker,
credential or egress fault is ours), and servers the deployment configures in
`OPENGENI_MCP_SERVERS`. The tag is set where a customer's server enters a
run's settings (`origin: "customer"`); the runtime keeps first-party servers,
bridges, brokered servers and Codex Apps `platform` whatever the config says.
A brokered customer server's connect stays `platform`, because our broker gets
the credential; its tool calls (including ones that need a sign-in) are
`customer`.
It is attribution only and never changes retries, copy, approvals or access.

`OpenGeniMcpStrictConnectFailed` (critical) and `OpenGeniMcpBestEffortConnectFailureRatio`
select `origin!="customer"`, so series from older workers without the label
still count as ours during a rolling update. `OpenGeniMcpToolFailureRatio` and
`OpenGeniMcpToolServerFailing` read a metric that counts only `platform` calls.
`OpenGeniCustomerMcpStrictConnectFailed` is a warning for a customer's required
server failing at least three connects within 15 minutes for five minutes.
`OpenGeniCustomerMcpConnectFailureRatioHigh` and
`OpenGeniCustomerMcpToolFailureRatioHigh` are warning safety nets: more than
half of all customer-server connects or tool calls failing fleet-wide points
at a fault of ours (egress, DNS, the MCP client) that only shows on customers'
servers. The `[mcp] lifecycle operation failed` log carries `serverOrigin`.
`OpenGeniMcpToolOutcomeUncertain` (critical) also selects `origin!="customer"`;
a customer server dropping a call before confirming it warns as
`OpenGeniCustomerMcpToolOutcomeUncertain` instead, since only the customer or
vendor can confirm what happened there. Deployment operators can tag a server
in `OPENGENI_MCP_SERVERS` with `origin: "customer"` when it is a customer's.
`OpenGeniMcpCloseFailed` stays on every
origin: a leaked connection holds our resources whoever runs the server.

### One looping chat or a tool-server outage

A share of all tool calls can't tell the two apart: one chat calling a tool in
a loop can fail more often than every other chat together, while the outage of
a server few chats use disappears among all other calls. So the worker also
counts each `platform` call in
`opengeni_mcp_tool_calls_by_group_total{server_group,chat_group,result}`:

- `chat_group` is `00` to `15`, a hash of the chat's ID. A chat has the same
  group on every worker, so all its calls stay in one group.
- `server_group` is `opengeni` for Opengeni's own server and `external-00` to
  `external-15`, a hash of the host, for the others.
- `result` is what the call says about the server:
  - `ok`: it worked.
  - `server_fault`: the server didn't answer (a timeout, a lost connection, an
    uncertain outcome) or answered with HTTP 5xx.
  - `tool_error`: any other failure, such as a 404 or a plain `isError`. Either
    the server or the request can be wrong.
  - `auth_needed`: the account has to be connected again.

  Refused (`rejected`) and cancelled calls say nothing about the server and
  aren't counted. The cause is read only from typed fields (the thrown error, or
  `status` and `code` in `structuredContent.error`), never from the text.

The labels name nobody, and there are always 1,088 series per worker, all of
them zero from the start.

- `OpenGeniMcpToolFailureRatio` takes each chat group's failure share, leaves
  the two worst groups out and warns when the average of the rest is above 20%,
  with at least five failures outside the two groups with the most. Two, because
  the group with a loop in it need not have the highest share.
- `OpenGeniMcpToolServerFailing` warns when most calls to one server group are
  `server_fault` in at least two chat groups, with at least two such calls
  outside the group with the most. With `tool_error` it takes three chat groups
  and five calls, because two chats can each ask a healthy server for something
  wrong. `auth_needed` is left out. To find the server, search the worker logs for
  `[mcp] first failed tool call to a server in this turn` with that
  `serverGroup`. There is one line per server and turn, with `serverId` and the
  outcome.

The first needs failures in three groups and the second in two, so one chat can
never set them off. The other side of that: an outage only one chat meets
doesn't warn, and neither does one met only by chats that happen to share a
group (for two chats, 1 in 16). Two chats with one failed call each, or one with
two and one with a single call, don't warn either, nor does an outage only two
chats meet if the server answers every call with a plain tool error. A healthy
server in the same server group hides an outage only from chat groups that use
the healthy one more.

Turn attribution uses the accepted execution policy's upstream payer identity
and the typed failure committed by the winning settlement. It never infers
ownership from a model name or from the failure's display text. Only known
provider quota, rate, billing, plan and capacity refusals (including a failed
compaction request's closed `quotaScope`) and the closed
`providerAccountRefusal` marker are excluded. That marker is set from the
provider's own response when the customer's provider account refused to serve:
`byok_capacity_restricted` for an OpenRouter account restricted to its own
provider keys with no key eligible for the request (a 404 whose body carries
OpenRouter's restriction wording, since OpenRouter sends no structured code),
`customer_verification_required` for a Vercel AI Gateway 403 with that
structured type, and `key_limit_exceeded` for an OpenRouter 403 refusing the
customer's own key at the credit or budget limit the customer set on it, and
`credits_exhausted` for a Claude 400 whose wording says the customer's account
has no credits left or reached the API usage limit the customer set (Claude
sends both as `invalid_request_error`, so only that wording tells them from a
malformed request). An organization whose keys are all out of credits parks
its turns in a capacity wait that sends the request again every few minutes;
each refused recheck is still counted as a failed call, as
`customer_provider`, so the provider's own refusal stays visible while the
platform alert ignores it. Vercel AI Gateway credit and budget refusals (402) are already
exhausted quota. Other 404s, including other "No endpoints found" refusals, stay
platform failures. Generic provider-unavailable
turn failures remain unclassified because they can also represent our transport
or stream handling. Invalid tool
names, malformed requests, internal lease errors, persistence failures and
unknown errors remain platform failures even on a customer's connection.
Transport-call attribution uses reserved connected-provider identities (including
the workspace's direct and organization compatible connections) and
provider HTTP responses (401/402/403/429/5xx, and a 400 or 404 whose bounded body
clone carries the same account refusal); statusless failures remain unclassified. A
400 or 404 call is counted once its body clone is classified, off the request path; a
body that does not arrive within five seconds is counted unclassified. A 400
that is an account refusal is not counted in
`opengeni_model_invalid_requests_total`: it is not a malformed request. It
does not change retries, copy, billing, history or session outcomes.

The canonical turn-failure, model-call-failure and first-byte-availability alerts
exclude `failure_origin` values `customer_provider` and `customer_plan` (and,
for turns and first byte, `customer_tool_server`) from both sides of their
ratios and their traffic gates.
Runtime Failures keeps all outcomes and a separate customer provider, plan or
tool server failure series, and splits its MCP panels by `origin`. Customer
connection problems still belong in
the session and connection UI; they are not proof of a platform outage.

Custom dashboards and locally installed alert rules must adopt the same filter
only after deploying the instrumentation. Never subtract model-call counts from
turn failures: several calls can belong to one turn. Synthetic subscription
capacity checks should be reported separately from a platform-funded end-to-end
probe; a quota-exhausted subscription does not establish platform unavailability.
