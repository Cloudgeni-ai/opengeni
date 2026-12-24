import { createHash, randomUUID } from "node:crypto";
import { getSystemErrorMap } from "node:util";
import { SessionEventType } from "@opengeni/contracts";
import { API_SOURCE_FILES } from "./api-source-files";
import { DATABASE_SOURCE_FILES } from "./database-source-files";
import { RUNTIME_SOURCE_FILES } from "./runtime-source-files";
import { WORKER_SOURCE_FILES } from "./worker-source-files";

const CODES = [
  "operational_failure",
  "api_startup_failed",
  "api_unhandled_rejection",
  "api_uncaught_exception",
  "http_request_failed",
  "db_deadlock",
  "db_serialization_failure",
  "db_failure",
  "retained_process_fenced",
  "retained_process_proof_failed",
  "retained_process_observation_failed",
  "retained_process_settlement_failed",
  "sandbox_drain_failed",
  "mcp_orchestration_failed",
] as const;
const STAGES = [
  "observability.error",
  "startup",
  "running",
  "http.request",
  "session_events.append_generic",
  "session_events.append_for_turn_attempt",
  "preclaim",
  "session_attempts.claim",
  "failure_settlement",
  "sandbox_retained_processes.proof",
  "sandbox_retained_processes.observation",
  "sandbox_retained_processes.settlement",
  "sandbox_leases.drain",
  "mcp.session_create",
  "mcp.session_queue_message",
  "mcp.session_steer",
] as const;
const RETRIES = ["not_retryable", "exhausted", "unknown"] as const;
// Reviewed schema names, never a syntactic allowlist for arbitrary driver strings.
const CONSTRAINTS = new Set([
  "session_events_workspace_account_fk",
  "session_events_turn_association_check",
  "session_events_payload_bytes_check",
  "session_events_type_bytes_check",
  "session_events_duplicate_classification_check",
  "sandbox_retained_processes_reconcile_proof_check",
  "sandbox_retained_processes_reconcile_claim_check",
  "sandbox_retained_processes_settlement_check",
]);
const ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "AbortError",
  "DOMException",
  "NatsError",
  "SelfhostedControlError",
  "ConnectedCommandCollectionError",
  "OpStreamUnavailableError",
  "CompactionProviderResponseError",
  "EmptyCompactionSummaryError",
  "RangeError",
  "AggregateError",
  "PostgresError",
  "DrizzleQueryError",
  "RuntimeDatabasePostureError",
  "SessionEventPersistenceError",
  "SandboxWorkspaceMutationFencedError",
  "SandboxRetainedProcessTerminalError",
  "ProviderCommandObservationUnavailableError",
  "ClientError",
]);

// Human-reviewed code locations, not a regex permission to publish any path.
export const DIAGNOSTIC_SOURCE_FILES = [
  "apps/api/src/index.ts",
  "apps/api/src/app.ts",
  "apps/api/src/fatal-process-boundary.ts",
  ...API_SOURCE_FILES,
  "apps/api/src/sandbox/command-completion.ts",
  "apps/api/src/sandbox/metrics-ingestion.ts",
  "apps/api/src/sandbox/operation-inventory.ts",
  "apps/api/dist/process/index.js",
  ...RUNTIME_SOURCE_FILES,
  "apps/worker/src/activities/parent-wake.ts",
  "apps/worker/src/activities/session-state.ts",
  "apps/worker/src/activities/sandbox-lease.ts",
  ...WORKER_SOURCE_FILES,
  "apps/worker/dist/process/index.js",
  ...DATABASE_SOURCE_FILES,
  "packages/db/src/persistence-errors.ts",
  "packages/storage/src/index.ts",
  "packages/storage/src/azure-access.ts",
  "packages/storage/src/azure-blob.ts",
  "packages/storage/src/contract.ts",
  "packages/storage/src/gcs.ts",
  "packages/storage/src/multipart.ts",
  "packages/storage/src/object-values.ts",
  "packages/storage/src/provider-sdks.ts",
  "packages/storage/src/s3-metadata-probe.ts",
  "packages/storage/src/s3.ts",
  "packages/storage/src/uploads.ts",
  "packages/observability/src/index.ts",
  "packages/observability/src/default-metrics.ts",
  "packages/observability/src/interaction-metrics.ts",
  "packages/observability/src/observability.ts",
  "packages/observability/src/otlp.ts",
  "packages/observability/src/public-email-diagnostics.ts",
  "packages/observability/src/public-http-diagnostics.ts",
  "packages/observability/src/public-snapshot-diagnostics.ts",
  "packages/observability/src/public-telemetry-policy.ts",
  "packages/observability/src/public-telemetry.ts",
  "packages/observability/src/sandbox-operation-metrics.ts",
  "packages/observability/src/span-errors.ts",
  "packages/observability/src/startup-dependencies.ts",
  "packages/observability/src/telemetry-keys.ts",
  "packages/observability/src/tenancy-compatibility.ts",
  "packages/observability/src/values.ts",
  "packages/observability/src/workflow-wake-metrics.ts",
  "packages/observability/src/workspace-insights-metrics.ts",
] as const;

export const DIAGNOSTIC_POSTGRES_FUNCTIONS = [
  "admit_session_attempt_personal_resources",
  "admit_session_attempt_personal_resources_v1",
  "admit_session_attempt_personal_machine",
  "admit_session_attempt_personal_machine_v1",
  "admit_session_attempt_personal_documents",
  "bind_session_attempt_machine_consent",
  "carry_session_attempt_machine_authorization",
  "guard_session_admission_block",
  "workspace_instruction_policy_get_or_create_snapshot",
  "preference_registry_get_or_create_snapshot",
] as const;

const DIAGNOSTIC_RELATIONS = new Set([
  "sessions",
  "session_turns",
  "session_turn_attempts",
  "session_events",
  "session_history_items",
  "workspace_inference_controls",
  "preference_registry_snapshots",
]);

/** A statement identity, never its SQL text, identifiers outside this list, or parameters. */
function databaseStatement(error: unknown): { operation: string; relation: string } | undefined {
  const query = own(error, "query");
  if (typeof query !== "string") return undefined;
  const match = /^\s*(insert into|update|delete from)\s+"?([a-z_]+)"?(?=\s|\()/i.exec(
    query.slice(0, 256),
  );
  if (!match || !DIAGNOSTIC_RELATIONS.has(match[2]!)) return undefined;
  return { operation: match[1]!.toLowerCase().split(" ")[0]!, relation: match[2]! };
}

function reviewedSource(location: string): string | undefined {
  // Match an exact reviewed suffix; discard the host/deployment path entirely.
  return DIAGNOSTIC_SOURCE_FILES.find((file) => location === file || location.endsWith(`/${file}`));
}

function postgresContext(error: unknown): Array<{ functionName: string; line: number }> {
  if (errorKind(error) !== "PostgresError") return [];
  const where = own(error, "where");
  if (typeof where !== "string") return [];
  return where
    .slice(0, 8_192)
    .split("\n")
    .slice(0, 16)
    .flatMap((value) => {
      const match = /^PL\/pgSQL function (?:public\.)?([a-z_]+)\([^\n]*\) line (\d{1,7}) at /.exec(
        value,
      );
      if (!match || !DIAGNOSTIC_POSTGRES_FUNCTIONS.some((name) => name === match[1])) return [];
      return [{ functionName: match[1]!, line: Number(match[2]) }];
    })
    .slice(0, 8);
}

export type FailureDiagnosticInput = {
  code: (typeof CODES)[number];
  stage: (typeof STAGES)[number];
  retryDecision?: (typeof RETRIES)[number];
  error: unknown;
  diagnosticId?: string;
  attemptId?: string;
  sessionId?: string;
  parentSessionId?: string;
  processId?: string;
  turnId?: string;
  executionGeneration?: number;
  attempts?: number;
  sqlState?: string | null;
  constraint?: string;
  eventTypes?: readonly string[];
};

function own(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function errorKind(error: unknown): string {
  const name = own(error, "name");
  if (typeof name === "string" && ERROR_NAMES.has(name)) return name;
  try {
    const prototype = Object.getPrototypeOf(error);
    if (prototype === TypeError.prototype) return "TypeError";
    if (prototype === RangeError.prototype) return "RangeError";
    if (prototype === AggregateError.prototype) return "AggregateError";
    if (prototype === ReferenceError.prototype) return "ReferenceError";
    if (prototype === SyntaxError.prototype) return "SyntaxError";
    if (prototype === URIError.prototype) return "URIError";
    if (prototype === DOMException.prototype) return "DOMException";
  } catch {
    /* Untrusted proxies do not contribute type information. */
  }
  return "Error";
}

function* stackLocations(error: unknown) {
  const stack = own(error, "stack");
  if (typeof stack !== "string") return;
  for (const frame of stack.slice(0, 16_384).split("\n").slice(1, 33)) {
    const match = /(?:\(|\s)([^\s()]+):(\d{1,7}):(\d{1,7})\)?$/.exec(frame);
    if (!match) continue;
    const location = match[1]!;
    yield {
      location,
      source: reviewedSource(location),
      line: Number(match[2]),
      column: Number(match[3]),
    };
  }
}

// Closed runtime/driver codes, not a syntax rule for arbitrary error.code values.
const FATAL_CAUSE_CODES = new Set([
  ...Array.from(getSystemErrorMap().values(), ([name]) => name),
  "ABORT_ERR",
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_ARG_VALUE",
  "ERR_INVALID_STATE",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECTION_REFUSED",
  "CONNECT_TIMEOUT",
  // Malformed connection settings (packages/config/src/connection-url.ts).
  "INVALID_OPENGENI_DATABASE_NOTIFICATION_URL",
  "INVALID_OPENGENI_DATABASE_POOLER_URL",
  "INVALID_OPENGENI_DATABASE_URL",
  "INVALID_OPENGENI_NATS_URL",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08P01",
  "23502",
  "23503",
  "23505",
  "23514",
  "40001",
  "40P01",
  "42501",
  "53300",
  "57014",
  "57P01",
  "57P02",
  "57P03",
]);

/** A closed runtime/driver code or the driver's SQLSTATE, from the error or what
 * it wraps (a query builder's error has none of its own). Never text. */
function fatalDriverCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current) && seen.size < 4) {
    seen.add(current);
    const code = own(current, "code");
    if (typeof code === "string") {
      if (FATAL_CAUSE_CODES.has(code)) return code;
      if (errorKind(current) === "PostgresError" && /^[0-9A-Z]{5}$/.test(code)) return code;
    }
    current = own(current, "cause");
  }
  return undefined;
}

/** Only the top-level class, a reviewed code and up to three reviewed locations.
 * Additional locations must come from trusted deployment artifacts, never the error. */
export function fatalErrorLogCause(
  error: unknown,
  bundleSources: ReadonlyMap<string, string>,
): {
  kind: string;
  code: string;
  frames: string[];
} {
  const rawCode = own(error, "code");
  const code =
    typeof rawCode === "number" && Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 16
      ? String(rawCode)
      : (fatalDriverCode(error) ?? "unknown");
  const frames: string[] = [];
  for (const { location, source, line, column } of stackLocations(error)) {
    const reviewed = source ?? bundleSources.get(location);
    if (!reviewed) continue;
    frames.push(`${reviewed}:${line}:${column}`);
    if (frames.length === 3) break;
  }
  return { kind: errorKind(error), code, frames };
}

/** No arbitrary property reads, Error.toJSON, messages, SQL, parameters or function names. */
export function failureDiagnostic(input: FailureDiagnosticInput, revision?: string) {
  const causes: Array<{
    kind: string;
    providerStatus?: number;
    frames: Array<{ locationHash: string; source?: string; line: number; column: number }>;
  }> = [];
  const pgContext: Array<{ functionName: string; line: number }> = [];
  const seen = new Set<unknown>();
  let causeSqlState: string | undefined;
  let statement: ReturnType<typeof databaseStatement>;
  let rejectionReason: "personal_machine_owner_required" | undefined;
  let error = input.error;
  while (error && typeof error === "object" && !seen.has(error) && causes.length < 4) {
    seen.add(error);
    const kind = errorKind(error);
    const numericCode = own(error, "code");
    // Only numeric gRPC status codes; no provider details, URLs or command text.
    const providerStatus =
      typeof numericCode === "number" &&
      Number.isInteger(numericCode) &&
      numericCode >= 0 &&
      numericCode <= 16
        ? numericCode
        : undefined;
    const driverCode = kind === "PostgresError" ? own(error, "code") : undefined;
    if (!causeSqlState && typeof driverCode === "string" && /^[0-9A-Z]{5}$/.test(driverCode)) {
      causeSqlState = driverCode;
    }
    pgContext.push(...postgresContext(error).slice(0, 8 - pgContext.length));
    if (
      kind === "PostgresError" &&
      driverCode === "42501" &&
      own(error, "message") === "only the personal machine owner may attach it" &&
      postgresContext(error).some(
        ({ functionName }) => functionName === "admit_session_attempt_personal_machine",
      )
    ) {
      rejectionReason = "personal_machine_owner_required";
    }
    statement ??= databaseStatement(error);
    // Even a path/function can contain a credential. Keep source-location
    // fingerprints plus line/column, not untrusted textual stack bytes.
    const frames = Array.from(stackLocations(error), ({ location, source, line, column }) => ({
      locationHash: createHash("sha256").update(location).digest("hex"),
      ...(source ? { source } : {}),
      line,
      column,
    }));
    causes.push({
      kind,
      ...(providerStatus === undefined ? {} : { providerStatus }),
      frames,
    });
    error = own(error, "cause");
  }
  const uuid = (value: unknown) =>
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      ? value
      : undefined;
  return {
    schema: "opengeni.failure-diagnostic.v1",
    diagnosticId: uuid(input.diagnosticId) ?? randomUUID(),
    code: CODES.includes(input.code) ? input.code : "db_failure",
    stage: STAGES.includes(input.stage) ? input.stage : "failure_settlement",
    retryDecision:
      input.retryDecision && RETRIES.includes(input.retryDecision)
        ? input.retryDecision
        : "unknown",
    attemptId: uuid(input.attemptId),
    sessionId: uuid(input.sessionId),
    parentSessionId: uuid(input.parentSessionId),
    processId: uuid(input.processId),
    turnId: uuid(input.turnId),
    executionGeneration:
      Number.isSafeInteger(input.executionGeneration) &&
      input.executionGeneration! >= 1 &&
      input.executionGeneration! <= 2_147_483_647
        ? input.executionGeneration
        : undefined,
    attempts:
      Number.isSafeInteger(input.attempts) && input.attempts! >= 0 && input.attempts! <= 1_000_000
        ? input.attempts
        : undefined,
    sqlState:
      typeof input.sqlState === "string" && /^[0-9A-Z]{5}$/.test(input.sqlState)
        ? input.sqlState
        : causeSqlState,
    constraint:
      input.constraint && CONSTRAINTS.has(input.constraint) ? input.constraint : undefined,
    deploymentRevision: revision && /^[0-9a-f]{40}$/.test(revision) ? revision : undefined,
    causes,
    postgresContext: pgContext,
    databaseStatement: statement,
    rejectionReason,
    eventTypes: (input.eventTypes ?? [])
      .slice(0, 32)
      .filter((type) => SessionEventType.safeParse(type).success),
  };
}
