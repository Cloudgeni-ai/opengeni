import { isProjectedClientErrorText } from "@opengeni/contracts/client-error-report";
import { projectErrorCauseAttributes } from "./error-cause";
import { INTERACTION_OPERATION_REASONS } from "./interaction-metrics";
import { MESSAGE_FINGERPRINT_PATTERN } from "./message-fingerprint";
import { projectManagedEmailDeliveryDiagnosticAttributes } from "./public-email-diagnostics";
import {
  projectApiFatalDiagnosticAttributes,
  projectHttpDiagnosticAttributes,
  projectPublicChannelADiagnosticAttributes,
} from "./public-http-diagnostics";
import { projectSnapshotDiagnosticAttributes } from "./public-snapshot-diagnostics";
import {
  PUBLIC_GITHUB_REDELIVERY_NUMBER_FIELDS,
  PUBLIC_PROCESS_MEMORY_NUMBER_FIELDS,
  PUBLIC_RECORDING_NUMBER_FIELDS,
  PUBLIC_STORED_ROWS_NUMBER_FIELDS,
  PUBLIC_TELEMETRY_ATTRIBUTE_KEYS,
  PUBLIC_TELEMETRY_CLIENT_ERROR_TEXT_ATTRIBUTES,
  PUBLIC_TELEMETRY_ERROR_CLASSES,
  PUBLIC_TELEMETRY_ERROR_CODES,
  PUBLIC_TELEMETRY_ERROR_MESSAGES,
  PUBLIC_TELEMETRY_ERROR_ORIGINS,
  PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS,
  PUBLIC_TELEMETRY_PROVIDER_ERROR_TEXT_ATTRIBUTES,
  REALTIME_PROVIDER_ERROR_TOKEN_PATTERN,
} from "./public-telemetry-policy";
import { SANDBOX_OPERATION_BACKENDS } from "./sandbox-operation-metrics";
import { PUBLIC_STARTUP_DEPENDENCIES } from "./startup-dependencies";
import {
  TEMPORAL_SDK_COMPONENT_PATTERN,
  TEMPORAL_TYPE_NAME_PATTERN,
  projectTemporalFailureFacts,
} from "./temporal-sdk-logger";
import type { Attributes } from "./values";

export function projectPublicTelemetryAttributes(attributes: Attributes): Attributes {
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
      ...projectStoredRowsDiagnosticAttributes(attributes),
      ...projectIndependentSessionTitleDiagnosticAttributes(attributes),
      ...projectTemporalSdkDiagnosticAttributes(attributes),
      ...projectContextCompactionAttributes(attributes),
      ...projectManagedEmailDeliveryDiagnosticAttributes(attributes),
      ...projectNatsMessageDropAttributes(attributes),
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
          PUBLIC_GITHUB_REDELIVERY_NUMBER_FIELDS.has(key) ||
          PUBLIC_STORED_ROWS_NUMBER_FIELDS.has(key)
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

/**
 * A dropped live NATS message keeps its closed role and failed step
 * (packages/events) when the cause carries an error code.
 */
function projectNatsMessageDropAttributes(attributes: Attributes): Attributes {
  const { subscriptionKind, reason } = attributes;
  const pattern = PUBLIC_TELEMETRY_OPAQUE_ATTRIBUTE_PATTERNS.get("subscriptionKind")!;
  if (typeof subscriptionKind !== "string" || !pattern.test(subscriptionKind)) return {};
  return {
    subscriptionKind,
    ...(reason === "decode" || reason === "size_limit" || reason === "consumer" ? { reason } : {}),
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

function projectStartupDependencyAttributes(attributes: Attributes): Attributes {
  if (
    attributes.errorClass !== "StartupDependencyError" ||
    (attributes.errorCode !== "startup_dependency_retry" &&
      attributes.errorCode !== "startup_dependency_waiting")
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
  "StoredRowsOperationError",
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A chat whose rows could not be moved to storage (worker
 * stored-rows-failure.ts): the ids an operator needs to find the chat, and the
 * thrown error's class name. Never message text. Log only, never a metric label.
 */
function projectStoredRowsDiagnosticAttributes(attributes: Attributes): Attributes {
  if (attributes.errorClass !== "StoredRowsOperationError") return {};
  const { workspaceId, sessionId, causeClass } = attributes;
  const id = (value: unknown) => typeof value === "string" && UUID_PATTERN.test(value);
  return {
    ...(id(workspaceId) ? { workspaceId } : {}),
    ...(id(sessionId) ? { sessionId } : {}),
    ...(typeof causeClass === "string" && SANDBOX_REAPER_CAUSE_CLASS_PATTERN.test(causeClass)
      ? { causeClass }
      : {}),
  };
}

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
