import {
  Observability,
  type ObservabilityOptions,
  type ObservabilitySettings,
} from "./observability";

export {
  failureOrigin,
  isConnectionOwnedModelId,
  isCustomerEndpointMetricProvider,
  isCustomerManagedMetricProvider,
  isProviderAccountRefusal,
  PROVIDER_ACCOUNT_REFUSALS,
  type FailureOrigin,
  type ProviderAccountRefusal,
} from "./failure-attribution";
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
} from "./org-agent-metrics";
export { failureDiagnostic, fatalErrorLogCause } from "./failure-diagnostic";
export { createLogThrottle, type LogThrottle } from "./log-throttle";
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
export * from "./default-metrics";
export {
  installEventLoopBlockLog,
  markEventLoopStep,
  runInEventLoopSlices,
  trackEventLoopStep,
  watchEventLoopBlocks,
  type EventLoopBlock,
} from "./event-loop-steps";
export {
  type InteractionOperationMetricObservation,
  interactionOperationMetricObserver,
  initializeInteractionOfflineMetrics,
  INTERACTION_MACHINE_GROUPS,
  type InteractionAuthMetricObservation,
  interactionAuthMetricObserver,
  type InteractionInterventionMetricObservation,
  interactionInterventionMetricObserver,
} from "./interaction-metrics";
export * from "./observability";
export { parseHeaders } from "./otlp";
export {
  SNAPSHOT_ARCHIVE_REASONS,
  type SnapshotArchiveReason,
} from "./public-snapshot-diagnostics";
export {
  type SandboxOperationMetricObservation,
  sandboxOperationMetricObserver,
  sandboxCaptureWaitMetricObserver,
  AGENT_STEP_PHASE_BUCKETS,
  SANDBOX_ROUTED_OPERATION_PHASES,
  sandboxRoutedOperationMetricObserver,
} from "./sandbox-operation-metrics";
export {
  type StartupDependencyRetryEvent,
  type StartupDependencyWaitingEvent,
  logStartupDependencyRetry,
  logStartupDependencyWaiting,
} from "./startup-dependencies";
export * from "./telemetry-keys";
export {
  TENANCY_COMPATIBILITY_LANES,
  type TenancyCompatibilityLane,
  recordTenancyCompatibilityLaneUse,
} from "./tenancy-compatibility";
export type { AttributeValue, Attributes, MetricLabels } from "./values";
export { recordWorkflowWakeReconciliation } from "./workflow-wake-metrics";
export * from "./workspace-insights-metrics";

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

export function createObservability(
  settings: ObservabilitySettings,
  options: ObservabilityOptions,
): Observability {
  return new Observability(settings, options);
}
