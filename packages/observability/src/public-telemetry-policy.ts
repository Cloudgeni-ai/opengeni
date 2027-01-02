import {
  CLIENT_DESKTOP_APP_VERSION_PATTERN,
  CLIENT_ERROR_REVISION_PATTERN,
  CLIENT_ERROR_ROUTE_PATTERN,
  type ClientErrorDetailField,
} from "@opengeni/contracts/client-error-report";
import { TEMPORAL_SDK_COMPONENT_PATTERN, TEMPORAL_TYPE_NAME_PATTERN } from "./temporal-sdk-logger";

/**
 * External logs and OTLP are public/third-party projections, not canonical
 * Opengeni storage. Only this reviewed closed set of operational fields may
 * cross that boundary. Unknown keys are omitted regardless of their value, so
 * a new diagnostic, identifier, command, response, or provider field cannot
 * become public by accident. This is schema projection, never value inspection
 * or rewriting.
 */
export const PUBLIC_TELEMETRY_ATTRIBUTE_KEYS = new Set([
  "http.request.method",
  "http.response.status_code",
  "opengeni.route",
  "opengeni.duration_ms",
  "opengeni.finalization_duration_ms",
  "opengeni.trigger_kind",
  "opengeni.status",
  // Child spans under API requests (trace-context.ts startChildSpan): how many
  // the request's span budget dropped, and a query's returned row count.
  "opengeni.child_spans_dropped",
  "db.response.returned_rows",
  // Statement summary on database transaction and savepoint spans (packages/db
  // database-spans.ts): counts and milliseconds only.
  "opengeni.db.statements",
  "opengeni.db.statements_duration_ms",
  "opengeni.db.slowest_statement_duration_ms",
  "opengeni.db.first_statement_delay_ms",
  "opengeni.db.statement_spans_dropped",
  "error.type",
  "error.status_code",
  "method",
  "route",
  "status",
  "durationMs",
  "attempt",
  "attempts",
  // Runtime database posture findings now, and before they cleared.
  "findingCount",
  "previousFindingCount",
  "examined",
  "registered",
  "failed",
  "delayMs",
  "provider",
  "providerApi",
  "model",
  "inputTokens",
  "outputTokens",
  "cachedTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  // A chat's subscription account changed between two model calls (worker
  // "subscription account changed since previous model call"): whether the
  // previous call's prompt cache was still warm, and milliseconds since it.
  "promptCacheWarm",
  "msSincePreviousCall",
  "rejectedFields",
  "dependency",
  "activity",
  "backend",
  "op",
  "outcome",
  "eventType",
  "surface",
  "reason",
  "originalBytes",
  "deliveredBytes",
  "estimatedOriginalTokens",
  "estimatedDeliveredTokens",
  "fullEvidenceAvailable",
  "retainedOutputKind",
  "suppressedCount",
  // On-demand CPU profile summaries (cpu-sampling.ts): counts and durations.
  "cpuProfileWindowMs",
  "cpuProfileSamples",
  "cpuProfileBusyMs",
  "cpuProfileLongestBlockMs",
  "cpuProfileBlocksOver100Ms",
  // Event loop blocks (event-loop-steps.ts): milliseconds only.
  "eventLoopBlockedMs",
  "eventLoopCpuMs",
  "eventLoopStepMs",
  "eventLoopStepBeforeMs",
  // Database password rotation events (packages/db database-credentials.ts):
  // candidate positions, counts and whether a refusal was stale. Never a
  // password or file contents.
  "credentialIndex",
  "credentialFromIndex",
  "credentialToIndex",
  "credentialCandidates",
  "credentialStale",
  // Refused realtime negotiations (apps/api codex-realtime.ts): the provider's
  // HTTP status for the failed request.
  "providerStatus",
  // Model requests that ended without a response (worker "model request did
  // not complete"): how many stream events arrived, how many were model
  // output, and milliseconds since the last output. Counts only.
  "streamEvents",
  "streamProgressEvents",
  "msSinceProgress",
  // Model streams that failed after their first event (worker "model stream
  // failed after first byte"): milliseconds from that event to the failure.
  "msAfterFirstByte",
]);

/** Opaque correlation fields require both a reviewed name and a closed value
 * grammar. Merely adding one to the ordinary allow-list would let an unrelated
 * caller accidentally publish a raw identifier under that name. */
export const HTTP_REJECTION_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

const CPU_PROFILE_FRAMES_PATTERN = /^[\w$<>()[\]:./@ |#*,-]{0,2000}$/;

export const HTTP_REJECTION_REASON_PATTERN =
  /^(?:permission:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*|control:[a-z][a-z0-9_]{0,31}|[A-Za-z][A-Za-z0-9_.-]{0,63})$/;

export const REALTIME_PROVIDER_ERROR_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,63}$/;

const REALTIME_PROVIDER_VALUE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export const PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS = new Map<string, RegExp>([
  ["mcpCallKey", /^mcp_[0-9a-f]{32}$/],
  ["sandboxLeaseKey", /^slk_[0-9a-f]{32}$/],
  // The mode of a pass that moves chat rows to storage. Log only.
  ["storage", /^(?:off|compare|move)$/],
  // One logical turn across its attempts (turnTelemetryKey), one MCP server
  // route in one workspace (mcpServerTelemetryKey), and who runs that server.
  // Log only: neither key is ever a metric label.
  ["turnKey", /^ltk_[0-9a-f]{32}$/],
  ["mcpServerKey", /^msk_[0-9a-f]{32}$/],
  ["mcpServerOrigin", /^(?:platform|customer)$/],
  ["correlationId", /^[A-Za-z0-9._:-]{1,128}$/],
  // Managed account placement (apps/api/src/auth/signup-funnel-metrics.ts):
  // the new account's user id, the organization it landed in (or "none"), and
  // a closed "how". Operators read these to see who signed up and where they
  // went. Never an email address or name. Log only, never a metric label.
  ["managedAuthUserId", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/],
  [
    "placementOrganizationId",
    /^(?:none|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  ],
  // Which NATS subscription role dropped a live message (packages/events
  // NATS_SUBSCRIPTION_KINDS). Never a subject or identifier.
  [
    "subscriptionKind",
    /^(?:session_events|workspace_control|request_responder|agent_events|auth_callout)$/,
  ],
  ["placementVia", /^(?:default_organization|invitation|entra_sso|self_created|onboarding)$/],
  [
    "writerKinds",
    /^(?:tool_call|shell_session|pending_shell_start|remote_operation)(?:,(?:tool_call|shell_session|pending_shell_start|remote_operation)){0,3}$/,
  ],
  // Rejected-request classification (apps/api/src/http/rejection-telemetry.ts):
  // the public ErrorEnvelope code enum, a catalog permission or typed detail
  // code, and a one-way message hash. Never message text or identifiers.
  ["rejectionCode", HTTP_REJECTION_CODE_PATTERN],
  ["rejectionReason", HTTP_REJECTION_REASON_PATTERN],
  ["rejectionFingerprint", /^m_[0-9a-f]{10}$/],
  // A refusal's closed sub-reason, such as a site-runtime gateway signature
  // check (`missing_headers`, `skew`). Log only, never a metric label.
  ["rejectionDetail", /^[a-z][a-z_]{0,31}$/],
  // Who sent a refused request (apps/api rejectedCallerLogAttributes): the
  // hashed attempt key the worker logs as `correlationId`, a domain-separated
  // credential hash, and the User-Agent's first product token. Never a raw
  // identifier or credential. Log only, never a metric label.
  ["callerCorrelationId", /^turn_[0-9a-f]{32}$/],
  ["callerCredentialKey", /^cred_[0-9a-f]{32}$/],
  ["callerAgent", /^[A-Za-z][A-Za-z0-9._-]{0,47}(?:\/[0-9A-Za-z][0-9A-Za-z.+_-]{0,31})?$/],
  // A request's delegated bearer (apps/api delegatedRequestLogAttributes): its
  // signed principal kind, which Opengeni minter's subject prefix it carries,
  // its envelope, and which delegation secret verified it (current or one
  // being retired). Closed values only. Log only, never a metric label.
  ["delegatedPrincipalKind", /^(?:human_session|agent_attempt|service)$/],
  ["delegatedMintedBy", /^(?:worker|sandbox|site|service|user|other)$/],
  ["delegatedEnvelope", /^(?:standard|service_initiator|developer_setup)$/],
  ["delegatedKey", /^(?:current|previous|none)$/],
  // Which target a refused request named (apps/api rejectedTargetLogAttributes):
  // domain-separated hashes of the request path and of its workspace id, so
  // one target refused many times can be told from many targets. Never the
  // path or an identifier. Log only, never a metric label.
  ["rejectionTargetKey", /^tgt_[0-9a-f]{32}$/],
  ["rejectionWorkspaceKey", /^wsk_[0-9a-f]{32}$/],
  // Failed interaction operations, including failed receipts over HTTP 200.
  // The same lookup scheme as rejected requests; never metric dimensions.
  ["interactionWorkspaceKey", /^wsk_[0-9a-f]{32}$/],
  ["interactionTargetKey", /^tgt_[0-9a-f]{32}$/],
  ["callerSessionKey", /^tgt_[0-9a-f]{32}$/],
  // Web error beacon: a route PATTERN of lowercase literal and `$param`
  // segments (never a concrete path or id) and the bundle revision token, in
  // the exact wire grammar the API route admits.
  ["clientRoute", CLIENT_ERROR_ROUTE_PATTERN],
  ["clientRevision", CLIENT_ERROR_REVISION_PATTERN],
  // Desktop bridge-missing signal: the desktop app's version from its user
  // agent (digits, dots and a short prerelease tag), or `unknown`.
  ["clientAppVersion", new RegExp(`(?:${CLIENT_DESKTOP_APP_VERSION_PATTERN.source})|^unknown$`)],
  // Temporal SDK records (temporal-sdk-logger.ts): the SDK's closed component
  // enum and a code-registered workflow type name, never an identifier.
  ["sdkComponent", TEMPORAL_SDK_COMPONENT_PATTERN],
  // Optional package-version diagnostics from SDK requests. Never metric labels.
  ["sdkVersion", /^(?=.{1,80}$)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/],
  ["opengeni.sdk.version", /^(?=.{1,80}$)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/],
  ["workflowType", TEMPORAL_TYPE_NAME_PATTERN],
  // Worker per-activity memory: the code-registered step of a multi-step
  // activity that was running at the memory peak (markActivityPhase).
  ["activityPhase", /^[a-z][a-z0-9_]{0,63}$/],
  // CPU profile summaries: the report file under the temp directory, and
  // sampled code locations (function names and bundle file:line:column,
  // joined with counts and separators). Code identity, never request data.
  ["cpuProfilePath", /^\/[\w./-]{1,255}$/],
  ["cpuProfileTopSelf", CPU_PROFILE_FRAMES_PATTERN],
  ["cpuProfileLongestBlockTopStack", CPU_PROFILE_FRAMES_PATTERN],
  // Event loop blocks (event-loop-steps.ts): step names are code constants.
  ["eventLoopStep", /^[a-z][A-Za-z0-9 _-]{0,63}$/],
  ["eventLoopStepBefore", /^[a-z][A-Za-z0-9 _-]{0,63}$/],
  // Database query spans (packages/db database-spans.ts): the statement's
  // leading keyword and first table or routine name, read from the SQL text,
  // and the SQLSTATE of a failure. Never SQL text or bound parameters.
  ["db.system.name", /^postgresql$/],
  ["db.operation.name", /^[A-Z]{2,16}$/],
  ["db.collection.name", /^[a-z_][a-z0-9_]{0,62}$/],
  ["db.response.status_code", /^[0-9A-Z]{5}$/],
  // The slowest statement of a transaction or savepoint, by the same shape:
  // its leading keyword and optional first table or routine name.
  ["opengeni.db.slowest_statement", /^[A-Z]{2,16}(?: [a-z_][a-z0-9_]{0,62})?$/],
  // Instrumented clients (client-spans.ts): a code-chosen client name and the
  // method called on it.
  ["opengeni.client", /^[a-z][a-z0-9_]{0,31}$/],
  ["opengeni.client.operation", /^[A-Za-z][A-Za-z0-9_]{0,63}$/],
  // Database password rotation events: the code-chosen pool name, which
  // password file could not be read, and its errno code.
  ["databasePool", /^[a-z][a-z0-9-]{0,63}$/],
  ["credentialFile", /^(?:current|previous)$/],
  ["credentialFileErrorCode", /^[A-Z][A-Z0-9_]{0,31}$/],
  // Why a process is unready or a feature is off (packages/db
  // runtime-posture/readiness.ts): code-authored findings that name schema
  // objects and database roles, or why PostgreSQL refused a catalog lookup.
  // Never row data, SQL text or connection details.
  ["databasePostureFindings", /^[A-Za-z0-9 _$.,:;=()'"[\]/?-]{1,4096}$/],
  // Refused realtime negotiations (apps/api codex-realtime.ts): the failing
  // stage, the adapter's own code-authored failure message, identifier-shaped
  // provider error fields, and the provider call parameters with their source.
  // Never a provider response body, credential, account or request content.
  ["realtimeStage", /^(?:request|config|call)$/],
  // Model requests that ended without a response: the closed timeout class,
  // the closed transport label, and the provider protocol's last stream event
  // type name (for example `response.output_item.added`). Never event data.
  ["timeoutClass", /^(?:connect|headers|idle_stream|progress_stream|whole_request)$/],
  ["transport", /^(?:http|websocket_new|websocket_reused|websocket_incremental)$/],
  ["lastStreamEventType", /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$|^\[DONE\]$/],
  // Model streams that failed after their first event: the closed stage, the
  // configured provider's kind, the turn failure code the worker recorded,
  // and the error's class name. Never its message or the provider's body.
  ["streamStage", /^after_first_byte$/],
  ["providerKind", /^[a-z][a-z0-9_-]{0,31}$/],
  ["failureCode", /^[a-z][a-z0-9_]{0,63}$/],
  // Background sandbox starts that gave their turn no box (worker "early
  // sandbox start did not complete", which also sets failureCode from its own
  // closed codes): the closed provision stage. Never provider text.
  [
    "sandboxStartStage",
    /^(?:create|resume|exec_readiness|sibling_warming|lease_admission|lifecycle_wait|archive_recovery|configuration|provider_transport|unknown)$/,
  ],
  ["providerErrorClass", /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/],
  [
    "realtimeSetupPhase",
    /^(?:owner|candidates|lease|history|token|config|fence|provider_call|release)$/,
  ],
  ["realtimeFailureMessage", /^[A-Za-z][A-Za-z0-9 ._:()/-]{0,159}$/],
  ["providerErrorCode", REALTIME_PROVIDER_ERROR_TOKEN_PATTERN],
  ["providerErrorType", REALTIME_PROVIDER_ERROR_TOKEN_PATTERN],
  ["providerErrorParam", REALTIME_PROVIDER_ERROR_TOKEN_PATTERN],
  ["realtimeConfigSource", /^(?:remote|fallback)$/],
  ["realtimeAdvertisedVersion", REALTIME_PROVIDER_VALUE_PATTERN],
  ["realtimeProviderModel", REALTIME_PROVIDER_VALUE_PATTERN],
  ["realtimeProviderArchitecture", REALTIME_PROVIDER_VALUE_PATTERN],
  // Failed speech-to-text provider requests (core recording-transcription-request.ts,
  // which also sets providerErrorCode): the provider's id for the request,
  // and whether the audio was a meeting or a dictation.
  ["providerRequestId", /^[A-Za-z0-9._:-]{1,128}$/],
  ["recordingPurpose", /^(?:meeting|dictation)$/],
  ["recordingKey", /^rec_[0-9a-f]{32}$/],
  ["recordingTimingSource", /^(?:client|capture_timestamp)$/],
  ["recordingProviderRegion", /^[a-z0-9][a-z0-9-]{0,63}$/],
  // A dictation's microphone as its client saw it up to Stop: `silent` when
  // it sent no sound at all, so an empty transcript can be told apart.
  ["recordingMicrophone", /^(?:silent|sound)$/],
]);

export const PUBLIC_RECORDING_NUMBER_FIELDS = new Set([
  "audioSeconds",
  "sentAudioSeconds",
  "wallSeconds",
  "queueSeconds",
  "audioBytes",
  "chunkNumber",
  "trackNumber",
  "providerAttempt",
  "prepareWallSeconds",
  "convertWallSeconds",
  "diarizeWallSeconds",
  "alignWallSeconds",
  "transcribeWallSeconds",
  "segmentWallSeconds",
  "finishWallSeconds",
  // How much a completed transcript holds (never its words), so an empty one
  // stands out, and how long refused audio was against what it declared.
  "transcriptSegments",
  "transcriptCharacters",
  "audioMeasuredMilliseconds",
  "audioDeclaredMilliseconds",
  // A live speaker scan: how much of the track it reached, from where, and
  // how long it took, so a scan that goes through more than the new audio
  // or slows down as a meeting grows stands out.
  "audioMilliseconds",
  "previouslyScannedMilliseconds",
  "scannedMilliseconds",
  "elapsedMilliseconds",
  // Where a meeting track's time went after the meeting ended (and in a
  // scan): decoding, finding its sound, transcribing, telling its speakers
  // apart, and of that, how much an earlier scan had already gone through
  // and how long the speaker models waited for memory and then ran.
  "decodeMilliseconds",
  "prepareMilliseconds",
  "soundMilliseconds",
  "transcribeMilliseconds",
  "diarizeMilliseconds",
  "speakerReusedMilliseconds",
  "speakerModelChunks",
  "speakerWaitedMilliseconds",
  "speakerRanMilliseconds",
]);

/** Worker per-activity memory (apps/worker activity-memory-telemetry.ts): the
 * process resident set at an activity's start and peak, their difference, and
 * how many activities ran beside it. Non-negative numbers only. */
export const PUBLIC_PROCESS_MEMORY_NUMBER_FIELDS = new Set([
  "startRssBytes",
  "peakRssBytes",
  "peakRssGrowthBytes",
  "concurrentActivities",
]);

/** GitHub webhook redelivery passes (packages/core github-redelivery.ts):
 * how many deliveries a pass asked GitHub for again and how many are still
 * unsettled. Non-negative numbers only. */
export const PUBLIC_GITHUB_REDELIVERY_NUMBER_FIELDS = new Set(["redelivered", "unsettled"]);

/** What a pass that moves chat rows to storage did (apps/worker
 * code-call-answers.ts and chat-rows-pass.ts). Non-negative numbers only. */
export const PUBLIC_STORED_ROWS_NUMBER_FIELDS = new Set([
  "chats",
  "comparedFiles",
  "comparedRows",
  "comparedAnswers",
  "comparedChars",
  "differentRows",
  "differentAnswers",
  "movedFiles",
  "movedRows",
  "movedAnswers",
  "expiredFiles",
  "unfinishedFiles",
  "failedChats",
]);

/**
 * A failed provider request's own error message, the one other free-text
 * field, reviewed as a deliberate exception so a failed speech-to-text call
 * says why. It is the provider's error text about the request (never the
 * audio's words), admitted only when it is already exactly what the client
 * error projection produces: scrubbed of credentials and URL query strings
 * and within the message byte bound.
 */
export const PUBLIC_TELEMETRY_PROVIDER_ERROR_TEXT_ATTRIBUTES = new Set(["providerErrorMessage"]);

/**
 * Web client error diagnostics: the only free-text fields allowed across the
 * public boundary, reviewed as a deliberate exception so that a browser crash
 * report says why the page failed, not only where. They are error text that
 * can occasionally quote user content. A value is admitted only when it is
 * already exactly what the shared client-error projection produces (scrubbed
 * of obvious credentials and URL query strings, and within its per-field
 * byte bound), so a caller that passes raw text under one of these names
 * publishes nothing. No other caller uses these names.
 */
export const PUBLIC_TELEMETRY_CLIENT_ERROR_TEXT_ATTRIBUTES = new Map<
  string,
  ClientErrorDetailField
>([
  ["clientErrorName", "name"],
  ["clientErrorMessage", "message"],
  ["clientErrorStack", "stack"],
  ["clientComponentStack", "componentStack"],
]);

export const PUBLIC_CHANNEL_A_OPERATIONS = new Set([
  "fs.list",
  "fs.list-batch",
  "fs.read",
  "fs.write",
  "fs.delete",
  "fs.move",
  "fs.mkdir",
  "git.status",
  "git.diff",
  "git.read-batch",
  "git.log",
  "git.show",
  "terminal.exec",
  "terminal.pty.open",
  "terminal.pty.write",
  "terminal.pty.resize",
  "terminal.pty.close",
  "artifact.publish",
  "browser.create",
  "browser.resume",
  "browser.suspend",
  "browser.end",
  "browser.read",
  "browser.action",
  "browser.control",
  "browser.download.save",
  "browser.recording.save",
  "browser.attach",
  "browser.hold",
  "computer.create",
  "computer.end",
  "computer.read",
  "computer.action",
  "computer.control",
  "computer.attach",
  "read",
  "mutation",
]);

export const PUBLIC_CHANNEL_A_FAILURE_REASONS = new Set([
  "request_cancelled",
  "provider_read_busy",
  "provider_unavailable",
  "operation_deadline",
  "lifecycle_conflict",
  "request_rejected",
  "unexpected",
]);

export const PUBLIC_API_FATAL_PHASES = new Set(["startup", "running"]);

export const PUBLIC_API_FATAL_REASON_KINDS = new Set([
  "bigint",
  "boolean",
  "error",
  "function",
  "null",
  "number",
  "object",
  "string",
  "symbol",
  "undefined",
]);

/**
 * Public diagnostic values are protocol constants, never values inferred from
 * an exception's name, constructor, code, message, or enumerable properties.
 * Unknown classes collapse to one fixed fallback; unknown codes and origins
 * are omitted rather than copied through based on syntax.
 */
export const PUBLIC_TELEMETRY_ERROR_CLASSES = new Set([
  "ApiFatalOperationError",
  "OperationError",
  "CodexCheckpointOperationError",
  "CodexFleetShadowOperationError",
  "ComputerActionTimeoutError",
  "ContextCompactionError",
  "CredentialRenewalOperationError",
  "CredentialReadOperationError",
  "EventPublishOperationError",
  "GitCredentialRenewalOperationError",
  "HostExportOperationError",
  "HttpOperationError",
  "IndependentSessionTitleError",
  "InteractionControllerOperationError",
  "KnowledgeIndexOperationError",
  "ManagedEmailDeliveryError",
  "McpLifecycleError",
  "McpOperationError",
  "MemoryEmbeddingOperationError",
  "MemorySearchOperationError",
  "NatsAuthCalloutOperationError",
  "OAuthOperationError",
  "ParallelSessionTitleGenerationError",
  "ParallelSessionTitlePersistenceError",
  "RunCredentialRenewalOperationError",
  "SandboxChannelAOperationError",
  "SandboxReaperOperationError",
  "SessionArchiveOperationError",
  "SnapshotOperationError",
  "StartupDependencyError",
  "StoredRowsOperationError",
  "TelemetryExportError",
  "TemporalSdkOperationError",
  "CodemodeOperationError",
  "CodemodeTokenRenewalOperationError",
  "WorkerLifecycleOperation",
  "WorkerLifecycleOperationError",
  "WorkerOperationError",
  "WorkflowWakeOperationError",
]);

export const PUBLIC_TELEMETRY_ERROR_CODES = new Set([
  "action_timeout",
  "agent_command_wake_failed",
  "api_startup_failed",
  "api_uncaught_exception",
  "api_unhandled_rejection",
  "artifact_materializer_native_input_framing_failed",
  "artifact_materializer_native_snapshot_open_failed",
  "artifact_materializer_native_state_mismatch",
  "artifact_materializer_source_content_type_mismatch",
  "artifact_materializer_source_open_failed",
  "artifact_materializer_source_revalidation_failed",
  "artifact_materializer_source_stream_identity_mismatch",
  "cleared_goal_live_publish_failed",
  "codex_failover_checkpoint_failed",
  "codex_fleet_shadow_failed",
  "codex_lease_loss_checkpoint_failed",
  "codex_active_credential_read_failed",
  "command_yield_timeout",
  "compaction_provider_request_failed",
  "compaction_summary_empty",
  "conflict",
  "control_wake_dispatch_failed",
  "fenced_event_live_publish_failed",
  "forbidden",
  "host_export_batch_delivery_failed",
  "host_export_failure_settlement_stale",
  "host_export_pump_iteration_failed",
  "host_export_retention_prune_failed",
  "idempotency_conflict",
  "incompatible_exposed_ports",
  "independent_session_title_admission_failed",
  "independent_session_title_billing_failed",
  "independent_session_title_provider_request_failed",
  "independent_session_title_response_failed",
  "independent_session_title_settlement_failed",
  "interaction_controller_create_refused",
  "internal_error",
  "knowledge_index_defer_failed",
  "knowledge_index_embedding_failed",
  "knowledge_index_failed",
  "knowledge_index_persistence_failed",
  "knowledge_index_usage_limit_reached",
  "limit_exceeded",
  "mcp_close_failed",
  "mcp_connect_failed",
  "mcp_tool_call_failed",
  "mcp_tool_name_overlap",
  "mcp_tools_list_failed",
  "mcp_transport_failed",
  "memory_edit_embedding_failed",
  "memory_hybrid_vector_failed",
  "memory_save_embedding_failed",
  "model_context_window_exceeded",
  "model_request_size_exceeded",
  "nats_auth_callout_start_failed",
  "nested_agent_depth_exceeded",
  "nested_agent_depth_override_forbidden",
  "not_found",
  "oauth_operation_failed",
  "otlp_export_failed",
  "parallel_session_title_generation_failed",
  "parallel_session_title_persistence_failed",
  "payment_required",
  "provider_verification_failed",
  "sandbox_channel_a_cancelled",
  "sandbox_channel_a_lifecycle_conflict",
  "sandbox_channel_a_operation_deadline",
  "sandbox_channel_a_operation_failed",
  "sandbox_channel_a_provider_busy",
  "sandbox_channel_a_provider_unavailable",
  "sandbox_reaper_drain_failed",
  "sandbox_reaper_settlement_failed",
  "screenshot_capture_failed",
  "session_event_live_publish_failed",
  "session_archive_failed",
  "session_archive_hash_mismatch",
  "session_archive_object_missing",
  "session_archive_storage_failed",
  "session_workflow_wake_failed",
  "snapshot_operation_failed",
  "startup_dependency_retry",
  "startup_dependency_waiting",
  "stored_rows_different",
  "stored_rows_failed",
  "stored_rows_hash_mismatch",
  "stored_rows_object_missing",
  "stored_rows_storage_failed",
  "temporal_sdk_failure_logged",
  "tool_list_too_large",
  "tool_result_too_large",
  "codemode_operation_failed",
  "unauthenticated",
  "upstream_unavailable",
  "validation_failed",
  "worker_draining",
  "worker_operation_failed",
  "worker_shutdown_request_failed",
  "worker_cleanup_drain_exhausted",
  "workspace_control_live_publish_failed",
]);

// Human-readable descriptions come only from the reviewed protocol vocabulary,
// never an exception message or a caller-supplied errorMessage attribute.
export const PUBLIC_TELEMETRY_ERROR_MESSAGES = new Map(
  [...PUBLIC_TELEMETRY_ERROR_CODES].map((code) => [code, code.replaceAll("_", " ")]),
);

export const PUBLIC_TELEMETRY_ERROR_ORIGINS = new Set([
  "api",
  "core",
  "db",
  "events",
  "host-export",
  "oauth",
  "observability",
  "runtime",
  "sandbox-resume",
  "codemode",
  "worker",
  "worker-lifecycle",
]);
