export {
  failureOrigin,
  isCustomerEndpointMetricProvider,
  isCustomerManagedMetricProvider,
  isProviderAccountRefusal,
  PROVIDER_ACCOUNT_REFUSALS,
  type FailureOrigin,
  type ProviderAccountRefusal,
} from "./failure-attribution";
import { createHash, randomUUID } from "node:crypto";
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import { INTERACTION_DESTINATION_FAILURE_REASONS, SandboxBackend } from "@opengeni/contracts";
import {
  CLIENT_DESKTOP_APP_VERSION_PATTERN,
  CLIENT_ERROR_REVISION_PATTERN,
  CLIENT_ERROR_ROUTE_PATTERN,
  isProjectedClientErrorText,
  type ClientErrorDetailField,
} from "@opengeni/contracts/client-error-report";
import {
  currentTraceContext,
  validTraceContext,
  admissionTraceContext,
  withoutTraceContext,
  type ChildSpanRecorder,
  type SpanKind,
  type TraceContext,
} from "./trace-context";
import { ExportQueue } from "./export-queue";
import { failureDiagnostic, type FailureDiagnosticInput } from "./failure-diagnostic";
import { projectErrorCauseAttributes, projectErrorCauseMessage } from "./error-cause";
import { MESSAGE_FINGERPRINT_PATTERN } from "./message-fingerprint";
import { operationalErrorDiagnostic } from "./operational-error";
import { flushErrorReporter, reportError } from "./error-reporter";
export {
  errorReporterInstalled,
  flushErrorReporter,
  installErrorReporter,
  reportError,
  type ErrorReport,
  type ErrorReporter,
} from "./error-reporter";
export {
  errorCauseAttributes,
  errorCauseMessage,
  errorCauseSourceMessage,
  ERROR_CAUSE_MESSAGE_MAX_BYTES,
  PUBLIC_ERROR_CAUSE_NAMES,
  PUBLIC_INTERACTION_ERROR_CODES,
  PUBLIC_SANDBOX_FENCE_CODES,
  type ErrorCauseAttributes,
} from "./error-cause";
export { messageFingerprint, normalizeFingerprintMessage } from "./message-fingerprint";
export type { FailureDiagnosticInput } from "./failure-diagnostic";
export {
  AGENT_TOOL_CALL_OUTCOMES,
  AGENT_TOOL_METRIC_FAMILIES,
  agentToolCallOutcome,
  agentToolMetricFamily,
  recordAgentToolCall,
  type AgentToolCallOutcome,
  type AgentToolMetricFamily,
} from "./agent-tool-metrics";
export {
  ORG_AGENT_CREDENTIAL_OUTCOMES,
  ORG_AGENT_CREDENTIAL_SOURCES,
  ORG_AGENT_PUBLISH_MOVE_OUTCOMES,
  ORG_AGENT_RESOLVE_OUTCOMES,
  recordOrgAgentCredentialSource,
  recordOrgAgentPublishMove,
  recordOrgAgentResolve,
  type OrgAgentCredentialOutcome,
  type OrgAgentCredentialSource,
  type OrgAgentPublishMoveOutcome,
  type OrgAgentResolveOutcome,
} from "./org-agent-metrics";
export { failureDiagnostic, fatalErrorLogCause } from "./failure-diagnostic";
export { createLogThrottle, type LogThrottle } from "./log-throttle";
import {
  projectTemporalFailureFacts,
  TEMPORAL_SDK_COMPONENT_PATTERN,
  TEMPORAL_TYPE_NAME_PATTERN,
} from "./temporal-sdk-logger";
export {
  createTemporalSdkLogger,
  projectTemporalSdkLogRecord,
  TEMPORAL_SDK_FALLBACK_LOG_MESSAGE,
  type TemporalSdkLogger,
  type TemporalSdkLogLevel,
  type TemporalSdkLoggerOptions,
} from "./temporal-sdk-logger";
export {
  withMcpTelemetry,
  withMcpCallIdentity,
  bindMcpTelemetry,
  beginMcpPhase,
  measureMcpPhase,
  recordToolCatalogLimit,
  recordToolApproval,
  MCP_EXECUTION_PHASES,
} from "./mcp-timing";
export {
  currentTraceContext,
  withTraceContext,
  withoutTraceContext,
  startChildSpan,
  childSpanRecordingActive,
  parseTraceparent,
  traceparent,
  admissionTraceContext,
  linkCurrentSpanToAdmission,
  type ChildSpan,
  type ChildSpanAttributes,
  type SpanKind,
  type TraceContext,
} from "./trace-context";
export { traceClientCalls, traceFetch, tracedFetchTarget } from "./client-spans";
export {
  measureRecordingTiming,
  recordActiveRecordingTiming,
  recordRecordingTiming,
  recordingTimingContext,
  startActiveRecordingTiming,
  startRecordingTiming,
  withRecordingTiming,
  type RecordingTimingStage,
} from "./recording-timing";
export {
  analyzeCpuSamples,
  captureCpuSamplingProfile,
  installCpuSamplingSignal,
  type CpuSampleTrace,
  type CpuSamplingSummary,
} from "./cpu-sampling";

export type AttributeValue = string | number | boolean | null | undefined;
export type Attributes = Record<string, AttributeValue>;

// Opaque runtime identity shared by observers in this process, never a metric label.
const serviceInstanceId = randomUUID();

export type ObservabilitySettings = {
  serviceName: string;
  environment: string;
  deploymentRevision?: string | undefined;
  observabilityStructuredLogs: boolean;
  observabilityMetricsEnabled: boolean;
  observabilityOtlpEndpoint?: string | undefined;
  observabilityOtlpHeaders: string;
  /** Explicit restricted OTLP logs destination; never falls back to the public exporter. */
  observabilityDiagnosticsEndpoint?: string | undefined;
  observabilityDiagnosticsHeaders?: string | undefined;
  sandboxOwnershipEnabled?: boolean | undefined;
  sandboxLazyProvisionEnabled?: boolean | undefined;
  rigVerificationLeaseOwnershipEnabled?: boolean | undefined;
};

export type ObservabilityOptions = {
  component: string;
  now?: () => number;
  exporter?: (url: string, body: unknown, headers: Record<string, string>) => Promise<void>;
};

export type Span = {
  traceId: string;
  spanId: string;
  traceFlags?: string;
  addLink?: (context: TraceContext) => void;
  /** Present on roots started with `childSpanLimit`; scoped by withTraceContext. */
  childSpans?: ChildSpanRecorder;
  end: (input?: { attributes?: Attributes; error?: unknown }) => void;
};

export type MetricLabels = Record<string, AttributeValue>;

/**
 * Stable, non-reversible correlation key for one logical sandbox lease. Public
 * telemetry intentionally drops workspace/group identifiers; this key lets an
 * operator correlate API, worker, and reaper failures without publishing
 * either UUID. The domain separator prevents reuse as a generic identifier
 * digest.
 */
export function sandboxLeaseTelemetryKey(workspaceId: string, sandboxGroupId: string): string {
  return `slk_${createHash("sha256")
    .update("opengeni:sandbox-lease-telemetry:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(sandboxGroupId)
    .digest("hex")
    .slice(0, 32)}`;
}

/** Content-free lookup key for a worker execution attempt, never a metric label.
 * Operators derive it from authorized session/attempt records to find a trace
 * without publishing raw tenancy or conversation identifiers to telemetry. */
export function turnExecutionTelemetryKey(
  workspaceId: string,
  sessionId: string,
  attemptId: string,
): string {
  return `turn_${createHash("sha256")
    .update("opengeni:turn-execution-telemetry:v1\0")
    .update(workspaceId)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(attemptId)
    .digest("hex")
    .slice(0, 32)}`;
}

/**
 * Stable selectors shared by Opengeni's runtime metrics and optional
 * Prometheus/Grafana distribution. Operators can use these values for custom
 * namespaces and dashboard ConfigMaps without duplicating chart internals.
 */
export const OPENGENI_OBSERVABILITY_DISTRIBUTION = {
  monitoringNamespaceLabel: "opengeni.ai/monitoring",
  monitoringNamespaceLabelValue: "enabled",
  grafanaDashboardLabel: "grafana_dashboard",
  grafanaDashboardLabelValue: "1",
} as const;

// Every latency threshold an alert compares a quantile of this histogram
// against must be a bucket bound: histogram_quantile interpolates linearly
// inside a bucket, so a threshold between bounds measures where in the bucket
// the quantile lands, not how many requests exceed it. 2s is the core read
// alert's threshold (OpenGeniCoreReadLatencyHigh).
const httpHistogramBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 5, 10];
const durationHistogramBuckets = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 900, 1800, 3600,
];

const SANDBOX_OPERATION_BACKENDS = new Set<string>([...SandboxBackend.options, "unprovisioned"]);

const SANDBOX_OPERATION_NAMES = new Set([
  "desktopInput",
  "screenshot",
  "exec",
  "execCommand",
  "writeStdin",
  "cancelExecCommand",
  "readFile",
  "writeFile",
  "listDir",
  "pathExists",
  "viewImage",
  "materializeEntry",
  "editor.createFile",
  "editor.updateFile",
  "editor.deleteFile",
  "resolveExposedPort",
  "serializeSessionState",
]);

/**
 * Closed set of organization-tenancy compatibility lanes (the tenancy
 * migration's validate phase; see `docs/organization-tenancy.md`).
 *
 * Each entry names one legacy behaviour a live request can still take today.
 * The metric built from them is deliberately a COUNTER of lane USES, and it
 * measures exactly one thing: **is this lane still being exercised?** That is
 * the question the tenancy cutover gate ("zero incompatible writers") actually
 * asks, and it is answerable.
 *
 * It is emphatically NOT a burndown of unmigrated rows, and must never be
 * relabelled as one. Every one of these lanes is still *open*: the live write
 * paths keep producing rows in it, so no row-count predicate over any of them
 * can reach zero and a backlog gauge would read as a permanent, untruthful
 * unmigrated backlog. `docs/organization-tenancy.md` records, per lane, why -
 * including the lanes deliberately left uninstrumented because no truthful
 * signal exists for them yet.
 *
 * The recorded value is the lane name and nothing else. No organization,
 * workspace, session, subject, connection, or resource identity, and no
 * credential, name, or content, may ever become a label here.
 */
export const TENANCY_COMPATIBILITY_LANES = [
  /**
   * A NEW persistable `/workspace` mutation was refused because the writer
   * behind it has no recorded authority (`authority_unattributed`): either a
   * direct request whose principal froze the pre-0096 legacy initiator, or a
   * retained process whose pre-0277 row has no tenancy half. This counts
   * REFUSED MUTATIONS, not unattributed rows - the turn and process admission
   * lanes deliberately still accept a `legacy_unattributed` initiator, and
   * nothing may invent the missing authority or disturb the running provider
   * process.
   */
  "workspace_writer_unattributed",
] as const;
export type TenancyCompatibilityLane = (typeof TENANCY_COMPATIBILITY_LANES)[number];

const TENANCY_COMPATIBILITY_LANE_SET = new Set<string>(TENANCY_COMPATIBILITY_LANES);

const TENANCY_COMPATIBILITY_LANE_METRIC = {
  name: "opengeni_tenancy_compatibility_lane_uses_total",
  help: "Live uses of an organization-tenancy compatibility lane, by lane.",
} as const;

/**
 * Record one live use of a tenancy compatibility lane. Fail-safe by
 * construction: telemetry must never change an authorization or credential
 * outcome, so a registry failure is counted best-effort and swallowed here.
 */
export function recordTenancyCompatibilityLaneUse(
  observability: Observability | null | undefined,
  lane: TenancyCompatibilityLane,
): void {
  if (!observability) return;
  // An unreviewed lane name must not silently mint a new series.
  if (!TENANCY_COMPATIBILITY_LANE_SET.has(lane)) return;
  try {
    observability.incrementCounter({ ...TENANCY_COMPATIBILITY_LANE_METRIC, labels: { lane } });
  } catch {
    recordObserverFailure(observability, "tenancy_compatibility_lane");
  }
}

const INTERACTION_RESOURCES = new Set(["browser", "computer"]);
const INTERACTION_OPERATIONS = new Set([
  "create",
  "end",
  "suspend",
  "resume",
  "publish",
  "observe",
  "act",
  "open_target",
  "select_target",
  "close_target",
  "attach",
  "auth_start",
  "auth_report",
  "auth_verify",
  "intervention_create",
  "intervention_resolve",
]);
const INTERACTION_OUTCOMES = new Set([
  "prepared",
  "dispatched",
  "completed",
  "failed",
  "denied",
  "outcome_unknown",
  "stale",
  "cancelled",
]);
/** Receipt error codes (InteractionError.code) plus HTTP-derived refusals. */
const INTERACTION_OPERATION_REASONS = new Set([
  "none",
  "resource_not_found",
  "resource_unavailable",
  "controller_stale",
  "target_not_found",
  "target_stale",
  "observation_stale",
  "document_stale",
  "frame_stale",
  "locator_not_found",
  "locator_ambiguous",
  "locator_condition_unmet",
  "unsupported",
  "permission_denied",
  "machine_locked",
  "capacity_exhausted",
  "attempt_stale",
  "operation_conflict",
  "outcome_unknown",
  "invalid_action",
  "timeout",
  "tab_not_responding",
  "tab_crashed",
  "controller_lost",
  "driver_failed",
  // The website the browser was asked to load failed, not the browser.
  ...INTERACTION_DESTINATION_FAILURE_REASONS,
  "action_failed",
  "stale",
  "unauthenticated",
  "access_denied",
  "not_found",
  "conflict",
  "invalid_request",
  "rate_limited",
  "unavailable",
  "internal",
  "rejected",
  "control_unsupported",
  "control_os",
  "control_not_found",
  "control_consent_required",
  "control_timeout",
  "control_draining",
  "control_protocol",
  "control_stream",
  "control_agent_offline",
  "control_fenced",
  "control_payload_too_large",
  "control_unknown",
]);
const INTERACTION_MODES = new Set([
  "semantic",
  "coordinate",
  "keyboard",
  "clipboard",
  "permission",
  "lifecycle",
  "media",
  "auth",
  "human",
]);
const INTERACTION_AUTH_STATES = new Set([
  "discovering",
  "awaiting_choice",
  "awaiting_external_action",
  "working",
  "verified",
  "failed",
  "cancelled",
]);
const INTERACTION_INTERVENTION_KINDS = new Set([
  "manual_login",
  "mfa",
  "external_action",
  "confirmation",
  "other",
]);
const INTERACTION_INTERVENTION_OUTCOMES = new Set([
  "opened",
  "completed",
  "dismissed",
  "expired",
  "cancelled",
]);
const WORKSPACE_INSIGHTS_RANGES = new Set(["today", "week", "month", "ytd"]);
const WORKSPACE_INSIGHTS_OUTCOMES = new Set(["completed", "failed"]);
const workspaceInsightsDurationHistogramBuckets = [0.05, 0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 10, 30];
const PUBLIC_STARTUP_DEPENDENCIES = new Set([
  "Modal private-registry image",
  "NATS",
  "PostgreSQL runtime posture",
  "Postgres orchestrator",
  "Temporal",
  "Temporal client",
  "Temporal schedule (file upload reaper)",
  "Temporal schedule (sandbox reaper)",
  "Temporal schedule (session-workflow wake dispatcher)",
  "Temporal schedule (site auth maintenance)",
]);

/**
 * External logs and OTLP are public/third-party projections, not canonical
 * Opengeni storage. Only this reviewed closed set of operational fields may
 * cross that boundary. Unknown keys are omitted regardless of their value, so
 * a new diagnostic, identifier, command, response, or provider field cannot
 * become public by accident. This is schema projection, never value inspection
 * or rewriting.
 */
const PUBLIC_TELEMETRY_ATTRIBUTE_KEYS = new Set([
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
  "accountChangedFromPrevCall",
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
const HTTP_REJECTION_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const CPU_PROFILE_FRAMES_PATTERN = /^[\w$<>()[\]:./@ |#*,-]{0,2000}$/;
const HTTP_REJECTION_REASON_PATTERN =
  /^(?:permission:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*|control:[a-z][a-z0-9_]{0,31}|[A-Za-z][A-Za-z0-9_.-]{0,63})$/;
const REALTIME_PROVIDER_ERROR_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,63}$/;
const REALTIME_PROVIDER_VALUE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

const PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS = new Map<string, RegExp>([
  ["mcpCallKey", /^mcp_[0-9a-f]{32}$/],
  ["sandboxLeaseKey", /^slk_[0-9a-f]{32}$/],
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

const PUBLIC_RECORDING_NUMBER_FIELDS = new Set([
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
const PUBLIC_PROCESS_MEMORY_NUMBER_FIELDS = new Set([
  "startRssBytes",
  "peakRssBytes",
  "peakRssGrowthBytes",
  "concurrentActivities",
]);

/** GitHub webhook redelivery passes (packages/core github-redelivery.ts):
 * how many deliveries a pass asked GitHub for again and how many are still
 * unsettled. Non-negative numbers only. */
const PUBLIC_GITHUB_REDELIVERY_NUMBER_FIELDS = new Set(["redelivered", "unsettled"]);

/**
 * A failed provider request's own error message, the one other free-text
 * field, reviewed as a deliberate exception so a failed speech-to-text call
 * says why. It is the provider's error text about the request (never the
 * audio's words), admitted only when it is already exactly what the client
 * error projection produces: scrubbed of credentials and URL query strings
 * and within the message byte bound.
 */
const PUBLIC_TELEMETRY_PROVIDER_ERROR_TEXT_ATTRIBUTES = new Set(["providerErrorMessage"]);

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
const PUBLIC_TELEMETRY_CLIENT_ERROR_TEXT_ATTRIBUTES = new Map<string, ClientErrorDetailField>([
  ["clientErrorName", "name"],
  ["clientErrorMessage", "message"],
  ["clientErrorStack", "stack"],
  ["clientComponentStack", "componentStack"],
]);

const PUBLIC_CHANNEL_A_OPERATIONS = new Set([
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

const PUBLIC_CHANNEL_A_FAILURE_REASONS = new Set([
  "request_cancelled",
  "provider_read_busy",
  "provider_unavailable",
  "operation_deadline",
  "lifecycle_conflict",
  "request_rejected",
  "unexpected",
]);

const PUBLIC_API_FATAL_PHASES = new Set(["startup", "running"]);
const PUBLIC_API_FATAL_REASON_KINDS = new Set([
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
const PUBLIC_TELEMETRY_ERROR_CLASSES = new Set([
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
  "TelemetryExportError",
  "TemporalSdkOperationError",
  "CodemodeOperationError",
  "CodemodeTokenRenewalOperationError",
  "WorkerLifecycleOperation",
  "WorkerLifecycleOperationError",
  "WorkerOperationError",
  "WorkflowWakeOperationError",
]);

const PUBLIC_TELEMETRY_ERROR_CODES = new Set([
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
const PUBLIC_TELEMETRY_ERROR_MESSAGES = new Map(
  [...PUBLIC_TELEMETRY_ERROR_CODES].map((code) => [code, code.replaceAll("_", " ")]),
);

const PUBLIC_TELEMETRY_ERROR_ORIGINS = new Set([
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

export type SandboxOperationMetricObservation = {
  backend: string;
  op: string;
  outcome: "ok" | "not_found" | "rejected" | "failed";
  durationMs: number;
  materializationFailureReason?: string;
};

const MATERIALIZATION_FAILURE_REASONS = new Set([
  "path_not_visible",
  "command_failed",
  "command_pending",
  "invalid_response",
  "command_error",
]);
const MATERIALIZATION_FAILURE_METRIC = {
  name: "opengeni_sandbox_materialization_verification_failures_total",
  help: "Sandbox destination visibility-check failures by bounded reason; exact command evidence is retained in the session failure event.",
} as const;

export function createObservability(
  settings: ObservabilitySettings,
  options: ObservabilityOptions,
): Observability {
  return new Observability(settings, options);
}

/**
 * Default metrics whose collection walks the whole JavaScript heap on Bun.
 * Bun answers `v8.getHeapSpaceStatistics()` from a full heap census, which
 * blocks the event loop for hundreds of milliseconds on a busy process at
 * every scrape, stalling every request in flight. The per-space split is
 * V8-specific anyway; heap totals stay available from the cheap
 * `nodejs_heap_size_*` and `process_heap_bytes` series.
 */
export const FULL_HEAP_WALK_DEFAULT_METRICS = [
  "nodejs_heap_space_size_total_bytes",
  "nodejs_heap_space_size_used_bytes",
  "nodejs_heap_space_size_available_bytes",
] as const;

/**
 * Default metrics Bun cannot measure. Bun implements
 * `process._getActiveHandles()`, `process._getActiveRequests()` and
 * `process.getActiveResourcesInfo()` as empty lists, so the handle, request
 * and resource gauges read a constant 0 however many sockets, timers and
 * requests are live, and `process.memoryUsage().heapTotal`, which the heap
 * total gauge reads, is about a megabyte while the heap holds hundreds. A
 * constant that looks like a measurement is worse than no series. The real
 * heap stays available from `nodejs_heap_size_used_bytes`.
 */
export const BUN_UNMEASURED_DEFAULT_METRICS = [
  "nodejs_active_handles",
  "nodejs_active_handles_total",
  "nodejs_active_requests",
  "nodejs_active_requests_total",
  "nodejs_active_resources",
  "nodejs_active_resources_total",
  "nodejs_heap_size_total_bytes",
] as const;

/**
 * The default heap series kept on Bun. prom-client sets them only from the
 * `collect` of `nodejs_heap_size_total_bytes`, so once that gauge is dropped
 * they would read their initial 0 forever; each is replaced by a gauge of the
 * same name and help that reads its own value.
 */
const KEPT_DEFAULT_HEAP_SERIES = [
  {
    name: "nodejs_heap_size_used_bytes",
    help: "Process heap size used from Node.js in bytes.",
    read: (usage: NodeJS.MemoryUsage) => usage.heapUsed,
  },
  {
    name: "nodejs_external_memory_bytes",
    help: "Node.js external memory size in bytes.",
    read: (usage: NodeJS.MemoryUsage) => usage.external,
  },
] as const;

/** Remove the default metrics that are costly or meaningless on Bun. */
export function dropBunUnsuitableDefaultMetrics(
  registry: Registry,
  prefix: string,
  runtime: { bun?: string | undefined } = process.versions,
): void {
  if (!runtime.bun) return;
  for (const name of [...FULL_HEAP_WALK_DEFAULT_METRICS, ...BUN_UNMEASURED_DEFAULT_METRICS]) {
    registry.removeSingleMetric(`${prefix}${name}`);
  }
  for (const { name, help, read } of KEPT_DEFAULT_HEAP_SERIES) {
    const fullName = `${prefix}${name}`;
    if (!registry.getSingleMetric(fullName)) continue;
    registry.removeSingleMetric(fullName);
    registry.registerMetric(
      new Gauge({
        name: fullName,
        help,
        registers: [],
        collect() {
          const value = read(process.memoryUsage());
          if (Number.isFinite(value)) this.set(value);
        },
      }),
    );
  }
}

type MetricRegistration = {
  kind: "counter" | "gauge" | "histogram";
  labelNames: string[];
};

export class Observability {
  private spanBatch: unknown[] = [];
  private spanBatchScheduled = false;
  private readonly diagnosticQueue = new ExportQueue((outcome) => {
    this.incrementCounter({
      name: "opengeni_diagnostic_exports_total",
      help: "Protected diagnostic export outcomes.",
      labels: { outcome },
    });
  });
  private readonly registry = new Registry();
  private readonly counters = new Map<string, Counter<string>>();
  private readonly gauges = new Map<string, Gauge<string>>();
  private readonly histograms = new Map<string, Histogram<string>>();
  private readonly registrations = new Map<string, MetricRegistration>();
  private readonly exportQueue = new ExportQueue((outcome) => {
    this.incrementCounter({
      name: "opengeni_telemetry_exports_total",
      help: "Bounded telemetry export outcomes.",
      labels: { outcome },
    });
    if (outcome === "failed")
      this.warn("OTLP span export failed", {
        errorClass: "TelemetryExportError",
        errorCode: "otlp_export_failed",
        origin: "observability",
      });
  }, 8);
  private readonly now: () => number;
  private readonly exporter: (
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ) => Promise<void>;
  private readonly resourceAttributes: Attributes;

  constructor(
    private readonly settings: ObservabilitySettings,
    private readonly options: ObservabilityOptions,
  ) {
    this.now = options.now ?? Date.now;
    const exporter = options.exporter ?? defaultExporter;
    // Export runs outside the trace that produced the data, or an outbound-call
    // span would record (and then export) the export request itself.
    this.exporter = (url, body, headers) => withoutTraceContext(() => exporter(url, body, headers));
    this.resourceAttributes = {
      "service.name": settings.serviceName,
      "service.instance.id": serviceInstanceId,
      "deployment.environment": settings.environment,
      "opengeni.component": options.component,
      "opengeni.deployment_revision": settings.deploymentRevision || undefined,
    };
    this.registry.setDefaultLabels({
      service: settings.serviceName,
      environment: settings.environment,
      component: options.component,
      deployment_revision: settings.deploymentRevision ?? "dev",
    });
    if (settings.observabilityMetricsEnabled) {
      collectDefaultMetrics({ register: this.registry, prefix: "opengeni_" });
      dropBunUnsuitableDefaultMetrics(this.registry, "opengeni_");
      this.setGauge({
        name: "opengeni_build_info",
        help: "Opengeni build information.",
        labels: {
          version: buildVersion(),
          revision: settings.deploymentRevision ?? "dev",
        },
        value: 1,
      });
      this.registerSandboxRolloutConfig();
      this.registerTenancyCompatibilityLanes();
      if (["worker", "worker-control", "worker-turn", "api"].includes(options.component)) {
        // Publish the finite series at startup so a first failure has a zero
        // baseline and healthy zeroes differ from a missing instrumentation path.
        for (const backend of [...SANDBOX_OPERATION_BACKENDS, "unknown"]) {
          for (const reason of [...MATERIALIZATION_FAILURE_REASONS, "unknown"]) {
            this.incrementCounter({
              ...MATERIALIZATION_FAILURE_METRIC,
              labels: { backend, reason },
              amount: 0,
            });
          }
        }
      }
      if (options.component === "worker" || options.component === "worker-control") {
        for (const outcome of WORKFLOW_WAKE_OUTCOMES) {
          this.incrementCounter({ ...WORKFLOW_WAKE_METRIC, labels: { outcome }, amount: 0 });
        }
        for (const reason of [...WORKFLOW_WAKE_ADMISSION_BLOCKERS, "unknown"]) {
          this.incrementCounter({ ...WORKFLOW_WAKE_BLOCKER_METRIC, labels: { reason }, amount: 0 });
        }
      }
    }
  }

  /**
   * Publish every compatibility lane at zero on startup. Without this an
   * un-exercised lane has no series at all, and an operator cannot tell "this
   * lane is dormant" from "this lane was never wired up" - the two readings
   * that matter most to a cutover gate.
   */
  private registerTenancyCompatibilityLanes(): void {
    for (const lane of TENANCY_COMPATIBILITY_LANES) {
      this.incrementCounter({ ...TENANCY_COMPATIBILITY_LANE_METRIC, labels: { lane }, amount: 0 });
    }
  }

  private registerSandboxRolloutConfig(): void {
    const ownership = this.settings.sandboxOwnershipEnabled;
    const lazyConfigured = this.settings.sandboxLazyProvisionEnabled;
    const rigVerification = this.settings.rigVerificationLeaseOwnershipEnabled;
    if (
      typeof ownership !== "boolean" ||
      typeof lazyConfigured !== "boolean" ||
      typeof rigVerification !== "boolean"
    ) {
      return;
    }

    const values = [
      ["ownership", "configured", ownership],
      ["ownership", "effective", ownership],
      ["lazy_provision", "configured", lazyConfigured],
      ["lazy_provision", "effective", ownership && lazyConfigured],
      ["rig_verification_lease_ownership", "configured", rigVerification],
      ["rig_verification_lease_ownership", "effective", rigVerification],
    ] as const;
    for (const [feature, state, enabled] of values) {
      this.setGauge({
        name: "opengeni_sandbox_rollout_config",
        help: "Configured and effective sandbox rollout state for this workload revision.",
        labels: { feature, state },
        value: enabled ? 1 : 0,
      });
    }
  }

  debug(message: string, attributes: Attributes = {}): void {
    this.log("debug", message, attributes);
  }

  info(message: string, attributes: Attributes = {}): void {
    this.log("info", message, attributes);
  }

  warn(message: string, attributes: Attributes = {}): void {
    this.log("warn", message, attributes);
  }

  error(message: string, attributes: Record<string, unknown> = {}): void {
    const context: Attributes = Object.fromEntries(
      Object.entries(attributes).filter(
        ([key, value]) =>
          key !== "error" &&
          (value == null || ["string", "number", "boolean"].includes(typeof value)),
      ),
    ) as Attributes;
    if (attributes.error === undefined) {
      this.log("error", message, context);
      return;
    }
    const error = attributes.error;
    const sessionId = context.childSessionId ?? context.sessionId ?? context["opengeni.session_id"];
    const attemptId = context.attemptId ?? context["opengeni.attempt_id"];
    const input: FailureDiagnosticInput = {
      code: "operational_failure",
      stage: "observability.error",
      error,
      ...(typeof sessionId === "string" ? { sessionId } : {}),
      ...(typeof context.parentSessionId === "string"
        ? { parentSessionId: context.parentSessionId }
        : {}),
      ...(typeof context.turnId === "string" ? { turnId: context.turnId } : {}),
      ...(typeof attemptId === "string" ? { attemptId } : {}),
    };
    const projected = operationalErrorDiagnostic(input);
    try {
      this.recordFailureDiagnostic({ ...input, diagnosticId: projected.diagnostic.diagnosticId });
    } catch {
      // An unavailable diagnostic exporter must not suppress the local failure.
    }
    this.emitLog("error", message, context, projected.attributes);
    // The one place a logged Error reaches the optional error reporter, with
    // only what the public log line carries; a no-op unless one is installed.
    reportError({
      error,
      message,
      component: this.options.component,
      attributes: {
        ...cleanAttributes(projectPublicTelemetryAttributes(context)),
        ...projected.attributes,
      },
    });
  }

  log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    attributes: Attributes = {},
  ): void {
    this.emitLog(level, message, attributes);
  }

  private emitLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    attributes: Attributes,
    failureAttributes: Attributes = {},
  ): void {
    const publicAttributes = projectPublicTelemetryAttributes(attributes);
    if (!this.settings.observabilityStructuredLogs) {
      if (level === "warn") {
        console.warn(message);
      } else if (level === "error") {
        console.error(message);
      } else {
        console.log(message);
      }
      return;
    }
    const context = currentTraceContext();
    const record = {
      timestamp: new Date(this.now()).toISOString(),
      level,
      message,
      service: this.settings.serviceName,
      environment: this.settings.environment,
      component: this.options.component,
      ...cleanAttributes(publicAttributes),
      ...failureAttributes,
      ...(context ? { traceId: context.traceId, spanId: context.spanId } : {}),
    };
    const serialized = JSON.stringify(record);
    if (level === "warn") {
      console.warn(serialized);
    } else if (level === "error") {
      console.error(serialized);
    } else {
      console.log(serialized);
    }
  }

  startSpan(
    name: string,
    attributes: Attributes = {},
    options: {
      parent?: TraceContext | null;
      links?: TraceContext[];
      startTimeMs?: number;
      kind?: SpanKind;
      /**
       * Let code running under this span (database queries, outbound calls)
       * record child spans through startChildSpan, at most this many for the
       * whole tree and only until this span ends. Ignored while no OTLP
       * endpoint is configured, so unexported spans cost nothing.
       */
      childSpanLimit?: number;
    } = {},
  ): Span {
    const parent =
      options.parent === null
        ? undefined
        : validTraceContext(options.parent ?? currentTraceContext());
    const links = (options.links ?? []).slice(0, 8).flatMap((link) => {
      const valid = validTraceContext(link);
      return valid ? [valid] : [];
    });
    const traceId = parent?.traceId ?? randomHex(16);
    const spanId = randomHex(8);
    const now = this.now();
    const startMs = Number.isFinite(options.startTimeMs)
      ? Math.min(now, Math.max(0, options.startTimeMs!))
      : now;
    const kind = options.kind ?? "internal";
    let ended = false;
    let childSpansDropped = 0;
    const childSpanLimit =
      this.settings.observabilityOtlpEndpoint &&
      Number.isInteger(options.childSpanLimit) &&
      options.childSpanLimit! > 0
        ? options.childSpanLimit!
        : 0;
    let childSpansRemaining = childSpanLimit;
    const childSpans: ChildSpanRecorder | undefined =
      childSpanLimit > 0
        ? (childName, childAttributes, childKind, childParent) => {
            if (ended) return undefined;
            if (childSpansRemaining <= 0) {
              childSpansDropped++;
              return undefined;
            }
            childSpansRemaining--;
            return this.startSpan(childName, childAttributes, {
              parent: childParent,
              kind: childKind,
            });
          }
        : undefined;
    return {
      traceId,
      spanId,
      ...(parent?.traceFlags === undefined ? {} : { traceFlags: parent.traceFlags }),
      ...(childSpans ? { childSpans } : {}),
      addLink: (context) => {
        const valid = validTraceContext(context);
        if (
          !ended &&
          valid &&
          links.length < 8 &&
          !links.some((link) => link.traceId === valid.traceId && link.spanId === valid.spanId)
        )
          links.push(valid);
      },
      end: (input = {}) => {
        if (ended) {
          return;
        }
        ended = true;
        const telemetryError =
          input.error !== undefined && input.error !== null
            ? projectSpanErrorForTelemetry(input.error)
            : undefined;
        const errorAttributes = telemetryError ? errorToAttributes(telemetryError) : {};
        this.exportSpan({
          traceId,
          spanId,
          ...(parent ? { parentSpanId: parent.spanId } : {}),
          links,
          name: boundedOtlpString(name),
          kind,
          startMs,
          endMs: this.now(),
          attributes: {
            ...projectPublicTelemetryAttributes({
              ...attributes,
              ...input.attributes,
              ...(childSpansDropped > 0
                ? { "opengeni.child_spans_dropped": childSpansDropped }
                : {}),
              ...errorAttributes,
            }),
          },
          ...(telemetryError ? { error: telemetryError } : {}),
        });
      },
    };
  }

  recordHttpRequest(input: {
    method: string;
    route: string;
    status: number;
    durationSeconds: number;
  }): void {
    this.incrementCounter({
      name: "opengeni_http_requests_total",
      help: "Total HTTP requests handled by Opengeni.",
      labels: {
        method: input.method,
        route: input.route,
        status: String(input.status),
        component: this.options.component,
      },
    });
    this.observeHistogram({
      name: "opengeni_http_request_duration_seconds",
      help: "HTTP request duration in seconds.",
      buckets: httpHistogramBuckets,
      value: input.durationSeconds,
      labels: {
        method: input.method,
        route: input.route,
        // Keep successful latency separate from fast denials without adding
        // one histogram family per exact status code.
        status_class:
          Number.isInteger(input.status) && input.status >= 100 && input.status < 600
            ? `${Math.floor(input.status / 100)}xx`
            : "unknown",
        component: this.options.component,
      },
    });
  }

  /**
   * Count a rejected API request by route, status, public error code, and a
   * bounded reason (`permission:<name>`, a typed detail code, or
   * `unclassified`). Values outside the closed grammars collapse to `other` so
   * a malformed caller can never mint a free-form series.
   */
  recordHttpRejection(input: {
    method: string;
    route: string;
    status: number;
    code: string;
    reason: string;
  }): void {
    this.incrementCounter({
      name: "opengeni_http_request_rejections_total",
      help: "Rejected HTTP requests (status >= 400) by route, status, public error code, and bounded reason.",
      labels: {
        method: input.method,
        route: input.route,
        status: String(input.status),
        code: HTTP_REJECTION_CODE_PATTERN.test(input.code) ? input.code : "other",
        reason: HTTP_REJECTION_REASON_PATTERN.test(input.reason) ? input.reason : "other",
        component: this.options.component,
      },
    });
  }

  recordWorkerActivity(input: { activity: string; status: string; durationSeconds: number }): void {
    this.incrementCounter({
      name: "opengeni_worker_activity_runs_total",
      help: "Total worker activity executions.",
      labels: {
        activity: input.activity,
        status: input.status,
        component: this.options.component,
      },
    });
    this.observeHistogram({
      name: "opengeni_worker_activity_duration_seconds",
      help: "Worker activity duration in seconds.",
      buckets: durationHistogramBuckets,
      value: input.durationSeconds,
      labels: {
        activity: input.activity,
        component: this.options.component,
      },
    });
  }

  incrementCounter(input: {
    name: string;
    help?: string;
    labels?: MetricLabels;
    amount?: number;
  }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const counter = this.counter(
      input.name,
      input.help ?? `${input.name} counter.`,
      Object.keys(labels),
    );
    counter.inc(labels as never, input.amount ?? 1);
  }

  setGauge(input: { name: string; help?: string; labels?: MetricLabels; value: number }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const gauge = this.gauge(input.name, input.help ?? `${input.name} gauge.`, Object.keys(labels));
    gauge.set(labels as never, input.value);
  }

  incrementGauge(input: {
    name: string;
    help?: string;
    labels?: MetricLabels;
    amount?: number;
  }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const gauge = this.gauge(input.name, input.help ?? `${input.name} gauge.`, Object.keys(labels));
    gauge.inc(labels as never, input.amount ?? 1);
  }

  observeHistogram(input: {
    name: string;
    help?: string;
    labels?: MetricLabels;
    value: number;
    buckets?: number[];
  }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const histogram = this.histogram(
      input.name,
      input.help ?? `${input.name} histogram.`,
      Object.keys(labels),
      input.buckets ?? durationHistogramBuckets,
    );
    histogram.observe(labels as never, input.value);
  }

  async prometheusMetrics(): Promise<string> {
    if (!this.settings.observabilityMetricsEnabled) {
      return "";
    }
    return await this.registry.metrics();
  }

  /** Emit a content-free anchor after successful, non-replayed admission. */
  recordAdmissionTrace(eventId: string): void {
    const identity = admissionTraceContext(eventId);
    if (!identity) return;
    const current = currentTraceContext();
    const now = this.now();
    this.exportSpan({
      ...identity,
      name: "api.turn.admitted",
      startMs: now,
      endMs: now,
      attributes: {},
      links: current ? [current] : [],
    });
  }

  /** Emit a closed protected record independently of application persistence. */
  recordFailureDiagnostic(input: FailureDiagnosticInput): string {
    const record = failureDiagnostic(input, this.settings.deploymentRevision);
    const endpoint = this.settings.observabilityDiagnosticsEndpoint;
    if (!endpoint) {
      this.incrementCounter({
        name: "opengeni_diagnostic_exports_total",
        help: "Protected diagnostic export outcomes.",
        labels: { outcome: "disabled" },
      });
      return record.diagnosticId;
    }
    const context = currentTraceContext();
    const body = {
      resourceLogs: [
        {
          resource: { attributes: otlpAttributes(this.resourceAttributes) },
          scopeLogs: [
            {
              scope: { name: "@opengeni/observability/diagnostics", version: "1" },
              logRecords: [
                {
                  timeUnixNano: millisToNanos(this.now()),
                  severityNumber: 17,
                  severityText: "ERROR",
                  ...(context ? { traceId: context.traceId, spanId: context.spanId } : {}),
                  body: { stringValue: JSON.stringify(record) },
                },
              ],
            },
          ],
        },
      ],
    };
    this.diagnosticQueue.enqueue(() =>
      this.exporter(
        `${endpoint.replace(/\/$/, "")}/v1/logs`,
        body,
        parseHeaders(this.settings.observabilityDiagnosticsHeaders ?? ""),
      ),
    );
    return record.diagnosticId;
  }

  /** Best-effort bounded drain, including when a custom transport never settles. */
  async flush(timeoutMs = 1_000): Promise<void> {
    this.submitSpanBatch();
    await Promise.all([
      this.exportQueue.flush(timeoutMs),
      this.diagnosticQueue.flush(timeoutMs),
      flushErrorReporter(timeoutMs),
    ]);
  }

  private counter(name: string, help: string, labelNames: string[]): Counter<string> {
    const existing = this.counters.get(name);
    if (existing) {
      this.assertRegistration(name, "counter", labelNames);
      return existing;
    }
    this.register(name, "counter", labelNames);
    const metric = new Counter({ name, help, labelNames, registers: [this.registry] });
    this.counters.set(name, metric);
    return metric;
  }

  private gauge(name: string, help: string, labelNames: string[]): Gauge<string> {
    const existing = this.gauges.get(name);
    if (existing) {
      this.assertRegistration(name, "gauge", labelNames);
      return existing;
    }
    this.register(name, "gauge", labelNames);
    const metric = new Gauge({ name, help, labelNames, registers: [this.registry] });
    this.gauges.set(name, metric);
    return metric;
  }

  private histogram(
    name: string,
    help: string,
    labelNames: string[],
    buckets: number[],
  ): Histogram<string> {
    const existing = this.histograms.get(name);
    if (existing) {
      this.assertRegistration(name, "histogram", labelNames);
      return existing;
    }
    this.register(name, "histogram", labelNames);
    const metric = new Histogram({ name, help, labelNames, buckets, registers: [this.registry] });
    this.histograms.set(name, metric);
    return metric;
  }

  private register(name: string, kind: MetricRegistration["kind"], labelNames: string[]): void {
    const sorted = [...labelNames].sort();
    this.registrations.set(name, { kind, labelNames: sorted });
  }

  private assertRegistration(
    name: string,
    kind: MetricRegistration["kind"],
    labelNames: string[],
  ): void {
    const registration = this.registrations.get(name);
    const sorted = [...labelNames].sort();
    if (
      !registration ||
      registration.kind !== kind ||
      registration.labelNames.length !== sorted.length ||
      registration.labelNames.some((label, index) => label !== sorted[index])
    ) {
      throw new Error(
        `Metric ${name} was already registered as ${registration?.kind ?? "unknown"} ` +
          `with labels [${registration?.labelNames.join(",") ?? ""}], not ${kind} [${sorted.join(",")}]`,
      );
    }
  }

  private exportSpan(span: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    links: TraceContext[];
    name: string;
    kind?: SpanKind;
    startMs: number;
    endMs: number;
    attributes: Attributes;
    error?: TelemetrySpanError;
  }): void {
    if (!this.settings.observabilityOtlpEndpoint) {
      return;
    }
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: otlpAttributes(this.resourceAttributes),
          },
          scopeSpans: [
            {
              scope: {
                name: "@opengeni/observability",
                version: "0.1.0",
              },
              spans: [
                {
                  traceId: span.traceId,
                  spanId: span.spanId,
                  ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                  links: span.links.map(({ traceId, spanId }) => ({ traceId, spanId })),
                  name: span.name,
                  kind: OTLP_SPAN_KIND[span.kind ?? "internal"],
                  startTimeUnixNano: millisToNanos(span.startMs),
                  endTimeUnixNano: millisToNanos(span.endMs),
                  attributes: otlpAttributes(span.attributes),
                  status: span.error ? { code: 2, message: span.error.statusMessage } : { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    };
    this.spanBatch.push(body.resourceSpans[0]);
    // Coalesce spans for a short window: a per-microtask flush sent nearly every
    // span as its own request through the single serial export lane, which
    // overflowed the bounded queue under concurrent turns and dropped spans.
    if (!this.spanBatchScheduled) {
      this.spanBatchScheduled = true;
      const timer = setTimeout(() => {
        this.spanBatchScheduled = false;
        this.submitSpanBatch();
      }, SPAN_BATCH_WINDOW_MS);
      (timer as { unref?: () => void }).unref?.();
    }
    if (this.spanBatch.length >= SPAN_BATCH_MAX_SPANS) this.submitSpanBatch();
  }

  private submitSpanBatch(): void {
    if (!this.spanBatch.length || !this.settings.observabilityOtlpEndpoint) return;
    const resourceSpans = this.spanBatch;
    this.spanBatch = [];
    const endpoint = `${this.settings.observabilityOtlpEndpoint.replace(/\/$/, "")}/v1/traces`;
    this.exportQueue.enqueue(() =>
      this.exporter(
        endpoint,
        { resourceSpans },
        parseHeaders(this.settings.observabilityOtlpHeaders),
      ),
    );
  }
}

/** Spans buffered before one OTLP request; bounded well under the collector's request body cap. */
const SPAN_BATCH_MAX_SPANS = 256;
/** OTLP SpanKind numbers (opentelemetry-proto trace.proto). */
const OTLP_SPAN_KIND: Record<SpanKind, number> = { internal: 1, server: 2, client: 3 };
/** Longest a span waits in the batch before export. */
const SPAN_BATCH_WINDOW_MS = 250;

/**
 * Convert routed sandbox-provider observations into one bounded Prometheus
 * contract shared by API-direct and worker-turn execution. Provider/session
 * identifiers, commands, paths, and other request data can never become labels:
 * a future backend or operation is deliberately collapsed to `unknown` until
 * this allowlist is reviewed.
 *
 * The returned callback is fail-safe. Metrics must never change the provider
 * operation's result; a registration/exporter error is counted best-effort and
 * then swallowed at this telemetry boundary.
 */
export function sandboxOperationMetricObserver(
  observability: Observability,
): (observation: SandboxOperationMetricObservation) => void {
  return (observation) => {
    const backend = SANDBOX_OPERATION_BACKENDS.has(observation.backend)
      ? observation.backend
      : "unknown";
    const op = SANDBOX_OPERATION_NAMES.has(observation.op) ? observation.op : "unknown";
    try {
      observability.incrementCounter({
        name: "opengeni_sandbox_operations_total",
        help: "Physical routed sandbox provider operations by backend, operation, and outcome.",
        labels: { backend, op, outcome: observation.outcome },
      });
      observability.observeHistogram({
        name: "opengeni_sandbox_operation_duration_seconds",
        help: "Physical routed sandbox provider-operation duration in seconds.",
        labels: { backend, op },
        value: Math.max(0, observation.durationMs) / 1_000,
      });
      if (
        op === "materializeEntry" &&
        observation.outcome === "failed" &&
        observation.materializationFailureReason
      ) {
        const reason = MATERIALIZATION_FAILURE_REASONS.has(observation.materializationFailureReason)
          ? observation.materializationFailureReason
          : "unknown";
        observability.incrementCounter({
          ...MATERIALIZATION_FAILURE_METRIC,
          labels: { backend, reason },
        });
      }
    } catch {
      try {
        observability.incrementCounter({
          name: "opengeni_observability_observer_errors_total",
          help: "Observability observer failures isolated from product execution.",
          labels: { observer: "sandbox_operation" },
        });
      } catch {
        // The metrics registry itself is unhealthy. Product execution remains
        // authoritative and must not inherit an observability failure.
      }
    }
  };
}

/** Capture waits remain separate from physical provider-call accounting. */
export function sandboxCaptureWaitMetricObserver(observability: Observability) {
  return (observation: {
    backend: string;
    op: string;
    outcome: "ok" | "failed";
    durationMs: number;
    captureWaitStage: "admission" | "provider";
  }): void => {
    const stage = observation.captureWaitStage;
    if (stage !== "admission" && stage !== "provider") return;
    if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) return;
    const backend = SANDBOX_OPERATION_BACKENDS.has(observation.backend)
      ? observation.backend
      : "unknown";
    const op = SANDBOX_OPERATION_NAMES.has(observation.op) ? observation.op : "unknown";
    const outcome = observation.outcome === "ok" ? "completed" : "failed";
    try {
      observability.observeHistogram({
        name: "opengeni_sandbox_capture_wait_duration_seconds",
        help: "Workspace capture gate wait duration across every routed operation, not only startup.",
        labels: { backend, op, stage, outcome },
        value: observation.durationMs / 1_000,
      });
      observability
        .startSpan(
          `sandbox.capture_wait.${stage}`,
          { backend, outcome },
          {
            startTimeMs: Date.now() - observation.durationMs,
          },
        )
        .end({ ...(outcome === "failed" ? { error: true } : {}) });
    } catch {
      // Diagnostics never alter capture admission or physical settlement.
    }
  };
}

/** Seconds buckets for Opengeni work around one tool call or agent step. */
export const AGENT_STEP_PHASE_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];

/** Metric phase name of each routed sandbox operation phase. The routing
 * session's tool-call timing uses the same names. */
export const SANDBOX_ROUTED_OPERATION_PHASES = {
  resolution: "route",
  snapshotWait: "snapshot_wait",
  mutationAdmission: "admission",
  providerOperation: "provider",
  mutationSettlement: "settlement",
} as const;

const ROUTED_OPERATION_PHASES: Readonly<Record<string, string>> = SANDBOX_ROUTED_OPERATION_PHASES;

/**
 * Every complete routed sandbox operation, split into its exclusive phases:
 * route resolution, snapshot waits, durable mutation admission, the provider
 * call and durable mutation settlement; `other` is the rest of the operation
 * (provider-call admission, mutation tracking, retries) and `total` its whole
 * wall time. `op` and `backend` use the closed sets of
 * `opengeni_sandbox_operation_duration_seconds` (the provider-only duration),
 * so the two join; anything else is `unknown`.
 */
export function sandboxRoutedOperationMetricObserver(
  observability: Pick<Observability, "observeHistogram">,
): (observation: {
  op: string;
  outcome: string;
  backend?: string;
  durationMs: number;
  phases: Partial<Record<string, { durationMs: number }>>;
}) => void {
  return (observation) => {
    if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) return;
    const op = SANDBOX_OPERATION_NAMES.has(observation.op) ? observation.op : "unknown";
    const backend =
      observation.backend !== undefined && SANDBOX_OPERATION_BACKENDS.has(observation.backend)
        ? observation.backend
        : "unknown";
    const outcome = observation.outcome === "completed" ? "completed" : "failed";
    const observe = (phase: string, ms: number) =>
      observability.observeHistogram({
        name: "opengeni_sandbox_routed_operation_phase_seconds",
        help: "Seconds of one routed sandbox operation by backend, operation, outcome and exclusive phase (route, snapshot_wait, admission, provider, settlement, other), and in total.",
        buckets: AGENT_STEP_PHASE_BUCKETS,
        labels: { backend, op, outcome, phase },
        value: Math.max(0, ms) / 1_000,
      });
    try {
      let named = 0;
      for (const [phase, observed] of Object.entries(observation.phases)) {
        const name = ROUTED_OPERATION_PHASES[phase];
        if (!name || !observed || !Number.isFinite(observed.durationMs)) continue;
        named += Math.max(0, observed.durationMs);
        observe(name, observed.durationMs);
      }
      observe("other", observation.durationMs - named);
      observe("total", observation.durationMs);
    } catch {
      // Diagnostics never alter routing or physical settlement.
    }
  };
}

export type InteractionOperationMetricObservation = {
  resource: string;
  operation: string;
  outcome: string;
  mode: string;
  /** Bounded failure reason; `none` for successful or non-failed outcomes. */
  reason?: string | undefined;
  durationMs: number;
  replayed?: boolean | undefined;
};

/** Safe low-cardinality telemetry for Browser/Computer control operations.
 * Resource ids, URLs, locators, page/app text, and input values are excluded by
 * construction. Unknown future enum values collapse until explicitly reviewed. */
export function interactionOperationMetricObserver(
  observability: Observability | null | undefined,
): (observation: InteractionOperationMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    if (observation.replayed) return;
    const resource = boundedMetricEnum(INTERACTION_RESOURCES, observation.resource);
    const operation = boundedMetricEnum(INTERACTION_OPERATIONS, observation.operation);
    const outcome = boundedMetricEnum(INTERACTION_OUTCOMES, observation.outcome);
    const mode = boundedMetricEnum(INTERACTION_MODES, observation.mode);
    const reason = boundedMetricEnum(INTERACTION_OPERATION_REASONS, observation.reason ?? "none");
    try {
      observability.incrementCounter({
        name: "opengeni_interaction_operations_total",
        help: "Browser and Computer operations by bounded resource, operation, mode, outcome, and failure reason.",
        labels: { resource, operation, mode, outcome, reason },
      });
      observability.observeHistogram({
        name: "opengeni_interaction_operation_duration_seconds",
        help: "Browser and Computer operation duration in seconds.",
        labels: { resource, operation, mode },
        value: boundedMetricDuration(observation.durationMs),
      });
    } catch {
      recordObserverFailure(observability, "interaction_operation");
    }
  };
}

export type InteractionAuthMetricObservation = {
  state: string;
  durationMs: number;
  replayed?: boolean | undefined;
};

export function interactionAuthMetricObserver(
  observability: Observability | null | undefined,
): (observation: InteractionAuthMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    if (observation.replayed) return;
    const state = boundedMetricEnum(INTERACTION_AUTH_STATES, observation.state);
    try {
      observability.incrementCounter({
        name: "opengeni_interaction_auth_transitions_total",
        help: "Browser authentication transitions by bounded resulting state.",
        labels: { state },
      });
      observability.observeHistogram({
        name: "opengeni_interaction_auth_transition_duration_seconds",
        help: "Browser authentication transition request duration in seconds.",
        labels: { state },
        value: boundedMetricDuration(observation.durationMs),
      });
    } catch {
      recordObserverFailure(observability, "interaction_auth");
    }
  };
}

export type InteractionInterventionMetricObservation = {
  kind: string;
  outcome: string;
  waitMs?: number | undefined;
  replayed?: boolean | undefined;
};

export function interactionInterventionMetricObserver(
  observability: Observability | null | undefined,
): (observation: InteractionInterventionMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    if (observation.replayed) return;
    const kind = boundedMetricEnum(INTERACTION_INTERVENTION_KINDS, observation.kind);
    const outcome = boundedMetricEnum(INTERACTION_INTERVENTION_OUTCOMES, observation.outcome);
    try {
      observability.incrementCounter({
        name: "opengeni_interaction_interventions_total",
        help: "Human browser/computer interventions by bounded kind and outcome.",
        labels: { kind, outcome },
      });
      if (observation.waitMs !== undefined) {
        observability.observeHistogram({
          name: "opengeni_interaction_intervention_wait_seconds",
          help: "Time an interaction intervention remained open before settlement.",
          labels: { kind, outcome },
          value: boundedMetricDuration(observation.waitMs),
        });
      }
    } catch {
      recordObserverFailure(observability, "interaction_intervention");
    }
  };
}

export type WorkspaceInsightsMetricObservation = {
  range: string;
  providerFiltered: boolean;
  modelFiltered: boolean;
  outcome: string;
  durationMs: number;
};

/**
 * Identity-free route timing for Workspace Insights. The dedicated two-second
 * bucket is the service target; fixed enums and filter-presence flags keep
 * tenant ids and caller-supplied provider/model values out of telemetry.
 */
export function workspaceInsightsMetricObserver(
  observability: Observability | null | undefined,
): (observation: WorkspaceInsightsMetricObservation) => void {
  if (!observability) return () => undefined;
  return (observation) => {
    const range = boundedMetricEnum(WORKSPACE_INSIGHTS_RANGES, observation.range);
    const outcome = boundedMetricEnum(WORKSPACE_INSIGHTS_OUTCOMES, observation.outcome);
    const providerFilter = observation.providerFiltered ? "filtered" : "all";
    const modelFilter = observation.modelFiltered ? "filtered" : "all";
    const durationSeconds = boundedMetricDuration(observation.durationMs);
    try {
      observability.observeHistogram({
        name: "opengeni_workspace_insights_request_duration_seconds",
        help: "Workspace Insights route service duration by bounded range, filter presence, and outcome.",
        buckets: workspaceInsightsDurationHistogramBuckets,
        labels: {
          range,
          provider_filter: providerFilter,
          model_filter: modelFilter,
          outcome,
        },
        value: durationSeconds,
      });
      observability.info("Workspace Insights request measured", {
        surface: "workspace_insights",
        eventType: "request_latency",
        route: "/v1/workspaces/:workspaceId/insights",
        outcome,
        durationMs: Math.round(durationSeconds * 1_000),
      });
    } catch {
      recordObserverFailure(observability, "workspace_insights");
    }
  };
}

function boundedMetricEnum(allowed: ReadonlySet<string>, value: string): string {
  return allowed.has(value) ? value : "unknown";
}

const WORKFLOW_WAKE_ADMISSION_BLOCKERS = new Set([
  "pending_agent_steer",
  "pending_approval_response",
  "pending_compaction",
  "pending_goal_continuation",
  "pending_prompt_turn",
  "pending_quiescence",
  "pending_machine_input",
  "pending_input_wait",
]);
const WORKFLOW_WAKE_OUTCOMES = [
  "signal_accepted",
  "acknowledged",
  "pending_admission",
  "unconfirmed",
  "failed",
] as const;
const WORKFLOW_WAKE_METRIC = {
  name: "opengeni_session_workflow_wake_observations_total",
  help: "Workflow wake dispatch observations; signal acceptance overlaps with admission outcomes, and retries are counted again.",
};
const WORKFLOW_WAKE_BLOCKER_METRIC = {
  name: "opengeni_session_workflow_wake_admission_blockers_total",
  help: "Workflow wake dispatch attempts awaiting durable admission, by bounded blocker; repeated revisions count again.",
};

/** Dispatcher observations count attempts, including repeated observations of
 * the same revision. Transport acceptance is never an admission receipt. */
export function recordWorkflowWakeReconciliation(
  observability: Observability,
  result: {
    signaled: number;
    delivered: number;
    pendingAdmission: number;
    unconfirmed: number;
    failed: number;
    pendingAdmissionBlockers: Record<string, number | undefined>;
  },
): void {
  const count = (value: number | undefined) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  try {
    for (const [outcome, amount] of [
      ["signal_accepted", result.signaled],
      ["acknowledged", result.delivered],
      ["pending_admission", result.pendingAdmission],
      ["unconfirmed", result.unconfirmed],
      ["failed", result.failed],
    ] as const) {
      observability.incrementCounter({
        ...WORKFLOW_WAKE_METRIC,
        labels: { outcome },
        amount: count(amount),
      });
      if (count(amount) > 0) {
        // Use the reviewed public telemetry vocabulary. Arbitrary aggregate
        // property names are intentionally omitted by the external sink.
        observability.info("Session workflow wake dispatch observed", {
          surface: "session_workflow_wake",
          outcome,
          attempts: count(amount),
        });
      }
    }
    for (const [blocker, amount] of Object.entries(result.pendingAdmissionBlockers)) {
      if (count(amount) === 0) continue;
      const reason = boundedMetricEnum(WORKFLOW_WAKE_ADMISSION_BLOCKERS, blocker);
      observability.incrementCounter({
        ...WORKFLOW_WAKE_BLOCKER_METRIC,
        labels: { reason },
        amount: count(amount),
      });
      observability.info("Session workflow wake admission pending", {
        surface: "session_workflow_wake",
        outcome: "pending_admission",
        reason,
        attempts: count(amount),
      });
    }
  } catch {
    recordObserverFailure(observability, "session_workflow_wake");
  }
}

function boundedMetricDuration(durationMs: number): number {
  return Number.isFinite(durationMs) ? Math.max(0, durationMs) / 1_000 : 0;
}

function recordObserverFailure(observability: Observability, observer: string): void {
  try {
    observability.incrementCounter({
      name: "opengeni_observability_observer_errors_total",
      help: "Observability observer failures isolated from product execution.",
      labels: { observer },
    });
  } catch {
    // The metrics registry itself is unhealthy. Product execution remains
    // authoritative and must not inherit an observability failure.
  }
}

export type StartupDependencyRetryEvent = {
  label: string;
  attempt: number;
  attempts: number;
  delayMs: number;
  error: unknown;
};

export function logStartupDependencyRetry(
  observability: Observability,
  event: StartupDependencyRetryEvent,
): void {
  const dependency = PUBLIC_STARTUP_DEPENDENCIES.has(event.label) ? event.label : "Dependency";
  observability.warn(
    `Startup dependency ${dependency} check failed; retrying (${event.attempt}/${event.attempts} in ${event.delayMs}ms)`,
    {
      dependency,
      attempt: event.attempt,
      attempts: event.attempts,
      delayMs: event.delayMs,
      errorClass: "StartupDependencyError",
      errorCode: "startup_dependency_retry",
      origin: "observability",
    },
  );
}

function normalizeLabels(labels: MetricLabels = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]): [string, string] => [key, String(value)])
      .sort((left, right) => left[0].localeCompare(right[0])),
  );
}

function buildVersion(): string {
  return process.env.OPENGENI_VERSION ?? process.env.npm_package_version ?? "dev";
}

function cleanAttributes(attributes: Attributes): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) => value !== undefined),
  ) as Record<string, string | number | boolean | null>;
}

function projectPublicTelemetryAttributes(attributes: Attributes): Attributes {
  if ("errorClass" in attributes || "errorCode" in attributes) {
    return {
      ...projectStartupDependencyAttributes(attributes),
      ...projectPublicChannelADiagnosticAttributes(attributes),
      ...projectInteractionControllerDiagnosticAttributes(attributes),
      ...projectApiFatalDiagnosticAttributes(attributes),
      ...projectHttpDiagnosticAttributes(attributes),
      ...projectSnapshotDiagnosticAttributes(attributes),
      ...projectSqlStateDiagnosticAttributes(attributes),
      ...projectSandboxReaperDiagnosticAttributes(attributes),
      ...projectIndependentSessionTitleDiagnosticAttributes(attributes),
      ...projectTemporalSdkDiagnosticAttributes(attributes),
      ...projectContextCompactionAttributes(attributes),
      ...projectManagedEmailDeliveryDiagnosticAttributes(attributes),
      ...projectPublicDiagnosticAttributes(attributes),
    };
  }
  return {
    ...projectContextCompactionAttributes(attributes),
    ...Object.fromEntries(
      Object.entries(attributes).filter(([key, value]) => {
        if (value === undefined) return false;
        if (PUBLIC_TELEMETRY_ATTRIBUTE_KEYS.has(key)) return true;
        if (key === "interactionReason") {
          return typeof value === "string" && INTERACTION_OPERATION_REASONS.has(value);
        }
        if (
          PUBLIC_RECORDING_NUMBER_FIELDS.has(key) ||
          PUBLIC_PROCESS_MEMORY_NUMBER_FIELDS.has(key) ||
          PUBLIC_GITHUB_REDELIVERY_NUMBER_FIELDS.has(key)
        ) {
          return typeof value === "number" && Number.isFinite(value) && value >= 0;
        }
        const clientErrorField = PUBLIC_TELEMETRY_CLIENT_ERROR_TEXT_ATTRIBUTES.get(key);
        if (clientErrorField) {
          return typeof value === "string" && isProjectedClientErrorText(value, clientErrorField);
        }
        if (PUBLIC_TELEMETRY_PROVIDER_ERROR_TEXT_ATTRIBUTES.has(key)) {
          return (
            typeof value === "string" &&
            value.trim() === value &&
            isProjectedClientErrorText(value, "message")
          );
        }
        const pattern = PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS.get(key);
        return typeof value === "string" && pattern?.test(value) === true;
      }),
    ),
  };
}

function projectContextCompactionAttributes(attributes: Attributes): Attributes {
  if (attributes.op !== "context_compaction") return {};
  const projected: Attributes = { op: "context_compaction" };
  for (const [key, values] of [
    ["reason", ["operator", "proactive", "overflow"]],
    ["signalSource", ["provider", "operator", "history_footprint"]],
    [
      "historyFootprintDimension",
      ["json_bytes", "rows", "json_nodes", "json_properties", "images"],
    ],
  ] as const) {
    const value = attributes[key];
    if (typeof value === "string" && (values as readonly string[]).includes(value))
      projected[key] = value;
  }
  for (const key of [
    "signalTokens",
    "thresholdTokens",
    "historyFootprintActual",
    "historyFootprintThreshold",
    "requestBytes",
    "imageCount",
    "imageBase64Bytes",
    "systemBytes",
    "toolsBytes",
    "limitBytes",
  ]) {
    const value = attributes[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      projected[key] = value;
  }
  return projected;
}

/**
 * A browser or computer create the controller refused is settled as a failed
 * receipt, not an HTTP failure, so this is where its reviewed cause (driver
 * error class and code frame, never text from the machine) is logged.
 */
function projectInteractionControllerDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "InteractionControllerOperationError") return {};
  const op = attributes.op;
  return {
    ...(op === "browser.create" || op === "computer.create" ? { op } : {}),
    ...(attributes.outcome === "failed" ? { outcome: "failed" } : {}),
    ...projectErrorCauseAttributes(attributes),
  };
}

function projectApiFatalDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "ApiFatalOperationError") return {};
  const phase = attributes.phase;
  const reasonKind = attributes.reasonKind;
  return {
    ...(typeof phase === "string" && PUBLIC_API_FATAL_PHASES.has(phase) ? { phase } : {}),
    ...(typeof reasonKind === "string" && PUBLIC_API_FATAL_REASON_KINDS.has(reasonKind)
      ? { reasonKind }
      : {}),
  };
}

function projectHttpDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "HttpOperationError") return {};
  const method = attributes.method;
  const route = attributes.route;
  const reasonKind = attributes.reasonKind;
  const diagnosticId = attributes.diagnosticId;
  return {
    ...(typeof method === "string" &&
    ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method)
      ? { method }
      : {}),
    // Callers supply routeLabel(), not a URL, query, or concrete tenant path.
    ...(typeof route === "string" &&
    route.length <= 256 &&
    /^\/(?:[A-Za-z0-9_-]+|:[A-Za-z][A-Za-z0-9_]*)(?:\/(?:[A-Za-z0-9_-]+|:[A-Za-z][A-Za-z0-9_]*))*$/.test(
      route,
    )
      ? { route }
      : {}),
    ...(typeof reasonKind === "string" &&
    [
      "Error",
      "TypeError",
      "RangeError",
      "AggregateError",
      "PostgresError",
      "DrizzleQueryError",
      "SessionEventPersistenceError",
      "SandboxWorkspaceMutationFencedError",
      "Response",
    ].includes(reasonKind)
      ? { reasonKind }
      : {}),
    ...(typeof diagnosticId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(diagnosticId)
      ? { diagnosticId }
      : {}),
    ...projectErrorCauseAttributes(attributes),
    // Only an unclassified internal error logs its scrubbed cause message.
    ...(attributes.errorCode === "internal_error" ? projectErrorCauseMessage(attributes) : {}),
  };
}

function projectStartupDependencyAttributes(attributes: Attributes): Attributes {
  if (
    attributes.errorClass !== "StartupDependencyError" ||
    attributes.errorCode !== "startup_dependency_retry"
  ) {
    return {};
  }
  const dependency = attributes.dependency;
  const attempt = attributes.attempt;
  const attempts = attributes.attempts;
  const delayMs = attributes.delayMs;
  return {
    ...(typeof dependency === "string" && PUBLIC_STARTUP_DEPENDENCIES.has(dependency)
      ? { dependency }
      : {}),
    ...(typeof attempt === "number" && Number.isInteger(attempt) && attempt > 0 ? { attempt } : {}),
    ...(typeof attempts === "number" && Number.isInteger(attempts) && attempts > 0
      ? { attempts }
      : {}),
    ...(typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0 ? { delayMs } : {}),
  };
}

function projectPublicChannelADiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "SandboxChannelAOperationError") return {};
  const backend = attributes.backend;
  const op = attributes.op;
  const outcome = attributes.outcome;
  const reason = attributes.reason;
  const durationMs = attributes.durationMs;
  const sandboxLeaseKey = attributes.sandboxLeaseKey;
  return {
    ...(typeof backend === "string" && SANDBOX_OPERATION_BACKENDS.has(backend) ? { backend } : {}),
    ...(typeof op === "string" && PUBLIC_CHANNEL_A_OPERATIONS.has(op) ? { op } : {}),
    ...(outcome === "failed" ? { outcome } : {}),
    ...(typeof reason === "string" && PUBLIC_CHANNEL_A_FAILURE_REASONS.has(reason)
      ? { reason }
      : {}),
    ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? { durationMs }
      : {}),
    ...(typeof sandboxLeaseKey === "string" &&
    PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS.get("sandboxLeaseKey")?.test(sandboxLeaseKey)
      ? { sandboxLeaseKey }
      : {}),
    ...projectErrorCauseAttributes(attributes),
  };
}

/** Error classes a failed workspace save or restore may log by name. */
const SNAPSHOT_CAUSE_NAMES = new Set([
  "SnapshotTimeoutError",
  "SandboxProviderCaptureTimeoutError",
  "SandboxProviderError",
  "SandboxArchiveError",
  "SandboxSnapshotError",
  "SandboxRuntimeError",
  "SandboxLifecycleError",
  "WorkspaceArchiveIntegrityError",
]);

/** The Agents SDK's sandbox error codes and the workspace archive integrity
 * codes (`WorkspaceArchiveIntegrityCode`, packages/runtime). */
const SNAPSHOT_INTEGRITY_CODES = new Set([
  "archive_error",
  "snapshot_error",
  "runtime_error",
  "lifecycle_error",
  "provider_error",
  "archive_metadata_missing",
  "archive_metadata_invalid",
  "archive_base64_invalid",
  "archive_hash_mismatch",
  "archive_hydration_failed",
  "archive_object_missing",
  "archive_storage_unavailable",
  "workspace_fingerprint_unavailable",
  "workspace_changed_during_capture",
  "workspace_fingerprint_mismatch",
  "native_snapshot_reference_invalid",
  "native_snapshot_fallback_unverified",
  "workspace_capture_timeout",
]);

/** Why the archive check refused a workspace archive, as a closed class. */
export const SNAPSHOT_ARCHIVE_REASONS = [
  "hardlink_member",
  "symlink_member",
  "unsupported_member_type",
  "unsafe_member_path",
  "duplicate_member",
  "descends_through_non_directory",
  "protected_path_overlap",
  "member_count_limit",
  "extracted_size_limit",
  "input_size_limit",
  "truncated_archive",
  "invalid_tar_header",
  "other_archive_check",
  "tar_exit_nonzero",
] as const;
export type SnapshotArchiveReason = (typeof SNAPSHOT_ARCHIVE_REASONS)[number];

function projectSnapshotDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "SnapshotOperationError") return {};
  const projected: Attributes = {};
  const causeName = attributes.causeName;
  if (typeof causeName === "string" && SNAPSHOT_CAUSE_NAMES.has(causeName))
    projected.causeName = causeName;
  const integrityCode = attributes.integrityCode;
  if (typeof integrityCode === "string" && SNAPSHOT_INTEGRITY_CODES.has(integrityCode))
    projected.integrityCode = integrityCode;
  const archiveReason = attributes.archiveReason;
  if (
    typeof archiveReason === "string" &&
    (SNAPSHOT_ARCHIVE_REASONS as readonly string[]).includes(archiveReason)
  )
    projected.archiveReason = archiveReason;
  const archiveExitCode = attributes.archiveExitCode;
  if (
    typeof archiveExitCode === "number" &&
    Number.isInteger(archiveExitCode) &&
    archiveExitCode >= 0 &&
    archiveExitCode <= 255
  )
    projected.archiveExitCode = archiveExitCode;
  const name = attributes.providerErrorName;
  if (
    typeof name === "string" &&
    [
      "ClientError",
      "TimeoutError",
      "ConnectionError",
      "AuthError",
      "NotFoundError",
      "InvalidError",
      "RemoteError",
      "AbortError",
    ].includes(name)
  )
    projected.providerErrorName = name;
  const grpc = attributes.providerGrpcCode;
  if (
    name === "ClientError" &&
    typeof grpc === "number" &&
    Number.isInteger(grpc) &&
    grpc >= 0 &&
    grpc <= 16
  )
    projected.providerGrpcCode = grpc;
  const http = attributes.providerHttpStatus;
  if (typeof http === "number" && Number.isInteger(http) && http >= 100 && http <= 599)
    projected.providerHttpStatus = http;
  if (typeof attributes.providerRetryable === "boolean")
    projected.providerRetryable = attributes.providerRetryable;
  const leaseKey = attributes.sandboxLeaseKey;
  if (typeof leaseKey === "string" && /^slk_[0-9a-f]{32}$/.test(leaseKey))
    projected.sandboxLeaseKey = leaseKey;
  const epoch = attributes.leaseEpoch;
  if (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0)
    projected.leaseEpoch = epoch;
  return projected;
}

const SANDBOX_REAPER_CAUSE_CLASS_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;

/**
 * A sandbox reaper drain or retained-process settlement that failed
 * (worker retained-process-diagnostics.ts): the hashed lease key, backend and
 * epoch, the reviewed cause classification (class, fence code, SQLSTATE), and
 * a one-way fingerprint of the cause's message. Never message text or IDs;
 * the protected diagnostic named by `correlationId` holds the throw site.
 */
function projectSandboxReaperDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "SandboxReaperOperationError") return {};
  const { backend, leaseEpoch, sandboxLeaseKey, causeFingerprint, causeClass } = attributes;
  return {
    ...(typeof backend === "string" && SANDBOX_OPERATION_BACKENDS.has(backend) ? { backend } : {}),
    ...(typeof leaseEpoch === "number" && Number.isSafeInteger(leaseEpoch) && leaseEpoch >= 0
      ? { leaseEpoch }
      : {}),
    ...(typeof sandboxLeaseKey === "string" &&
    PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS.get("sandboxLeaseKey")?.test(sandboxLeaseKey)
      ? { sandboxLeaseKey }
      : {}),
    ...(typeof causeFingerprint === "string" && MESSAGE_FINGERPRINT_PATTERN.test(causeFingerprint)
      ? { causeFingerprint }
      : {}),
    // The thrown error's class name (a code identifier, never message text).
    ...(typeof causeClass === "string" && SANDBOX_REAPER_CAUSE_CLASS_PATTERN.test(causeClass)
      ? { causeClass }
      : {}),
    ...projectErrorCauseAttributes(attributes),
  };
}

/** Error classes whose logs may name the SQLSTATE of the database step that failed. */
const SQLSTATE_DIAGNOSTIC_ERROR_CLASSES = new Set([
  "KnowledgeIndexOperationError",
  "SessionArchiveOperationError",
]);

function projectSqlStateDiagnosticAttributes(attributes: Attributes): Attributes {
  if (
    typeof attributes.errorClass !== "string" ||
    !SQLSTATE_DIAGNOSTIC_ERROR_CLASSES.has(attributes.errorClass)
  )
    return {};
  const sqlState = attributes.sqlState;
  // A SQLSTATE is a five-character protocol code, never message or SQL text.
  return typeof sqlState === "string" && /^[0-9A-Z]{5}$/.test(sqlState) ? { sqlState } : {};
}

const SESSION_TITLE_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function projectIndependentSessionTitleDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "IndependentSessionTitleError") return {};
  // The failing error's class name and the provider's identifier-shaped error
  // code and type (worker independent-session-title.ts). Never message text.
  const { sessionTitleErrorName, providerErrorCode, providerErrorType } = attributes;
  return {
    ...(typeof sessionTitleErrorName === "string" &&
    SESSION_TITLE_ERROR_NAME_PATTERN.test(sessionTitleErrorName)
      ? { sessionTitleErrorName }
      : {}),
    ...(typeof providerErrorCode === "string" &&
    REALTIME_PROVIDER_ERROR_TOKEN_PATTERN.test(providerErrorCode)
      ? { providerErrorCode }
      : {}),
    ...(typeof providerErrorType === "string" &&
    REALTIME_PROVIDER_ERROR_TOKEN_PATTERN.test(providerErrorType)
      ? { providerErrorType }
      : {}),
  };
}

const MANAGED_EMAIL_KINDS = new Set([
  "email_verification",
  "password_reset",
  "organization_user_setup",
  "sign_in_method_changed",
  "account_deletion_completed",
  "billing_credit_notification",
  "site_abuse_notice",
]);
const MANAGED_EMAIL_ERROR_CLASS_PATTERN = /^[a-z0-9_-]{1,64}$/;
const MANAGED_EMAIL_PROVIDER_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// The SMTP transport's own Message-ID: a digest of the delivery key at the
// deployment's sender domain, never a recipient or provider-supplied value.
const MANAGED_EMAIL_MESSAGE_ID_PATTERN = /^<og\.[0-9a-f]{40}@[a-z0-9.-]{1,253}>$/;
const MANAGED_EMAIL_SENDER_DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function projectManagedEmailDeliveryDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "ManagedEmailDeliveryError") return {};
  // The delivery's bounded outcome, the provider's identifier-shaped error name
  // (its HTTP status or SMTP reply code travels as `status`), the deployment's
  // own sender domain and the SMTP transport's own digest-shaped Message-ID.
  // Recipients, bodies, links and provider message text never cross.
  const {
    deliveryOutcome,
    deliveryErrorClass,
    emailKind,
    emailProvider,
    providerErrorName,
    senderDomain,
    emailMessageId,
    builtInSender,
  } = attributes;
  return {
    ...(deliveryOutcome === "failed" || deliveryOutcome === "outcome_unknown"
      ? { deliveryOutcome }
      : {}),
    ...(typeof deliveryErrorClass === "string" &&
    MANAGED_EMAIL_ERROR_CLASS_PATTERN.test(deliveryErrorClass)
      ? { deliveryErrorClass }
      : {}),
    ...(typeof emailKind === "string" && MANAGED_EMAIL_KINDS.has(emailKind) ? { emailKind } : {}),
    ...(emailProvider === "resend" ||
    emailProvider === "ses" ||
    emailProvider === "smtp" ||
    emailProvider === "none"
      ? { emailProvider }
      : {}),
    ...(typeof providerErrorName === "string" &&
    MANAGED_EMAIL_PROVIDER_ERROR_NAME_PATTERN.test(providerErrorName)
      ? { providerErrorName }
      : {}),
    ...(typeof senderDomain === "string" && MANAGED_EMAIL_SENDER_DOMAIN_PATTERN.test(senderDomain)
      ? { senderDomain }
      : {}),
    ...(typeof emailMessageId === "string" && MANAGED_EMAIL_MESSAGE_ID_PATTERN.test(emailMessageId)
      ? { emailMessageId }
      : {}),
    ...(typeof builtInSender === "boolean" ? { builtInSender } : {}),
  };
}

function projectTemporalSdkDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "TemporalSdkOperationError") return {};
  const { sdkComponent, activity, workflowType, attempt, durationMs } = attributes;
  // Code-registered type names and the SDK's component enum only; task
  // tokens, workflow/run identifiers and the cause never cross this boundary.
  return {
    ...(typeof sdkComponent === "string" && TEMPORAL_SDK_COMPONENT_PATTERN.test(sdkComponent)
      ? { sdkComponent }
      : {}),
    ...(typeof activity === "string" && TEMPORAL_TYPE_NAME_PATTERN.test(activity)
      ? { activity }
      : {}),
    ...(typeof workflowType === "string" && TEMPORAL_TYPE_NAME_PATTERN.test(workflowType)
      ? { workflowType }
      : {}),
    ...(typeof attempt === "number" && Number.isInteger(attempt) && attempt > 0 ? { attempt } : {}),
    ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? { durationMs }
      : {}),
    ...projectTemporalFailureFacts(attributes),
  };
}

function projectPublicDiagnosticAttributes(attributes: Attributes): Attributes {
  const errorClass = attributes.errorClass;
  const errorCode = attributes.errorCode;
  const status = attributes.status;
  const origin = attributes.origin;
  const correlationId = attributes.correlationId;
  return {
    errorClass:
      typeof errorClass === "string" && PUBLIC_TELEMETRY_ERROR_CLASSES.has(errorClass)
        ? errorClass
        : "OperationError",
    ...(typeof errorCode === "string" && PUBLIC_TELEMETRY_ERROR_CODES.has(errorCode)
      ? { errorCode, errorMessage: PUBLIC_TELEMETRY_ERROR_MESSAGES.get(errorCode)! }
      : {}),
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
      ? { status }
      : {}),
    ...(typeof origin === "string" && PUBLIC_TELEMETRY_ERROR_ORIGINS.has(origin) ? { origin } : {}),
    ...(typeof correlationId === "string" &&
    PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS.get("correlationId")?.test(correlationId)
      ? { correlationId }
      : {}),
  };
}

type TelemetrySpanError = {
  type: string;
  statusCode?: number;
  statusMessage: string;
};

/**
 * External OTLP projection. It intentionally exports only error class/status
 * metadata and never mutates canonical Opengeni errors, events, or history.
 */
function projectSpanErrorForTelemetry(error: unknown): TelemetrySpanError {
  const statusCode = errorStatusCode(error);
  return {
    type: "OperationError",
    ...(statusCode === undefined ? {} : { statusCode }),
    statusMessage: statusCode === undefined ? "operation failed" : `HTTP ${statusCode}`,
  };
}

function errorStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  try {
    const value = (error as { status?: unknown; statusCode?: unknown }).status;
    const statusCode =
      Number.isInteger(value) && typeof value === "number"
        ? value
        : (error as { statusCode?: unknown }).statusCode;
    return Number.isInteger(statusCode) &&
      typeof statusCode === "number" &&
      statusCode >= 100 &&
      statusCode <= 599
      ? statusCode
      : undefined;
  } catch {
    // OTLP projection must never mask the exact internal failure.
    return undefined;
  }
}

function errorToAttributes(error: TelemetrySpanError): Attributes {
  return {
    "error.type": error.type,
    ...(error.statusCode === undefined ? {} : { "error.status_code": error.statusCode }),
  };
}

function otlpAttributes(
  attributes: Attributes,
): Array<{ key: string; value: Record<string, string | number | boolean> }> {
  return Object.entries(cleanAttributes(attributes)).map(([key, value]) => ({
    key,
    value: otlpValue(value),
  }));
}

function otlpValue(
  value: string | number | boolean | null,
): Record<string, string | number | boolean> {
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: value } : { doubleValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  return { stringValue: value === null ? "" : boundedOtlpString(value) };
}

function boundedOtlpString(value: string): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= 512) return value;
  return `${new TextDecoder().decode(bytes.slice(0, 509))}…`;
}

function millisToNanos(ms: number): string {
  return String(BigInt(Math.round(ms)) * 1_000_000n);
}

function randomHex(bytes: number): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");
}

export function parseHeaders(value: string): Record<string, string> {
  if (!value.trim()) {
    return {};
  }
  const entries: Array<[string, string]> = value
    .split(",")
    .map((pair): [string, string] => {
      const separator = pair.indexOf("=");
      if (separator === -1) {
        return [pair.trim(), ""];
      }
      return [pair.slice(0, separator).trim(), pair.slice(separator + 1).trim()];
    })
    .filter(([key]) => key.length > 0);
  return Object.fromEntries(entries);
}

async function defaultExporter(
  url: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(1_000),
  });
  // Export decisions use only the status; release the ignored response body.
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new Error(`OTLP endpoint returned HTTP ${response.status}`);
  }
}
