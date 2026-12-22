import { projectErrorCauseAttributes, projectErrorCauseMessage } from "./error-cause";
import {
  PUBLIC_API_FATAL_PHASES,
  PUBLIC_API_FATAL_REASON_KINDS,
  PUBLIC_CHANNEL_A_FAILURE_REASONS,
  PUBLIC_CHANNEL_A_OPERATIONS,
  PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS,
} from "./public-telemetry-policy";
import { SANDBOX_OPERATION_BACKENDS } from "./sandbox-operation-metrics";
import type { Attributes } from "./values";

export function projectApiFatalDiagnosticAttributes(attributes: Attributes): Attributes {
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

export function projectHttpDiagnosticAttributes(attributes: Attributes): Attributes {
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

export function projectPublicChannelADiagnosticAttributes(attributes: Attributes): Attributes {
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
