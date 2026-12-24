import { errorMessage } from "@opengeni/contracts/values";
import { SandboxLeaseTransitionError, SandboxOrganizationBoxLimitError } from "@opengeni/db";
import {
  ActiveBackendUnresolvableError,
  RoutingBackendRecoveryRequiredError,
  RoutingWorkspaceRootChangedError,
  SandboxBackendNotServedError,
  SelfhostedWorkspaceRootChangedError,
  isModalCommandStartOutcomeUnknownError,
  isProviderCommandObservationUnavailableError,
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
} from "@opengeni/runtime";
import { ComputeControlError, isSandboxProviderCapacityError } from "@opengeni/runtime/sandbox";
import {
  RUN_CREDENTIAL_FILES_NOT_REMOVED_CODE,
  RunCredentialFilesNotRemovedError,
} from "../earlier-run-credentials";
import { SandboxCapabilitiesChangedError } from "../provider-dispatch-barrier";
import {
  SANDBOX_MACHINE_RESTARTING_CODE,
  SANDBOX_PROCESS_START_FAILED_CODE,
  SandboxBoxNotSavedError,
  SandboxMachineBackError,
  SandboxMachineReplacingError,
  SandboxMachineRestartingError,
  SandboxProcessStartFailedError,
  SandboxSetupAgentUnavailableError,
  isSandboxProcessStartFailure,
  sanitizeSandboxProcessStartMessage,
} from "../sandbox-setup-agent-failure";
import {
  causeChain,
  isRawProviderCommandOutcomeUnknown,
  structuredRecoveryCauseGraph,
} from "./causes";
import {
  PROVIDED_SESSION_MANIFEST_REFUSED,
  SANDBOX_CAPACITY_UNAVAILABLE_CODE,
  SANDBOX_SERVICE_REFUSED_CODE,
  SANDBOX_SERVICE_UNAVAILABLE_CODE,
} from "./failure-codes";
import type { baseAgentRunFailurePayload } from "./failure-payload";

export type SandboxLifecycleTransitionDiagnostic = {
  sandboxGroupId: string;
  leaseEpoch: number;
  reason:
    | "capture_in_progress"
    | "rotation_in_progress"
    | "provider_recovery_in_progress"
    | "organization_sandbox_capacity";
  /** organization_sandbox_capacity only: the plan's running-box limit. */
  organizationBoxLimit?: number;
};

/**
 * Recover a typed sandbox lifecycle transition through the structural wrappers
 * used by parallel Agents SDK function-tool execution. Never infer transition
 * truth from message text: only the original class or an exact, fully-shaped
 * cross-package error object is accepted.
 */
export function sandboxLifecycleTransitionDiagnostic(
  error: unknown,
): SandboxLifecycleTransitionDiagnostic | null {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let inspected = 0;

  while (pending.length > 0 && inspected < 64) {
    const current = pending.shift();
    inspected += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    try {
      const record = current as Record<string, unknown>;
      const reason = record.reason;
      if (
        (current instanceof SandboxLeaseTransitionError ||
          record.name === "SandboxLeaseTransitionError") &&
        typeof record.sandboxGroupId === "string" &&
        record.sandboxGroupId.length > 0 &&
        typeof record.leaseEpoch === "number" &&
        Number.isSafeInteger(record.leaseEpoch) &&
        record.leaseEpoch >= 0 &&
        (reason === "capture_in_progress" ||
          reason === "rotation_in_progress" ||
          reason === "provider_recovery_in_progress" ||
          reason === "organization_sandbox_capacity")
      ) {
        const limit = record.organizationBoxLimit;
        return {
          sandboxGroupId: record.sandboxGroupId,
          leaseEpoch: record.leaseEpoch,
          reason,
          ...(reason === "organization_sandbox_capacity" &&
          typeof limit === "number" &&
          Number.isSafeInteger(limit) &&
          limit >= 0
            ? { organizationBoxLimit: limit }
            : {}),
        };
      }

      for (const key of ["cause", "error"] as const) {
        const nested = record[key];
        if (nested && typeof nested === "object") pending.push(nested);
      }
      if (Array.isArray(record.errors)) pending.push(...record.errors.slice(0, 32));
    } catch {
      // A hostile proxy or getter is not durable lifecycle evidence.
    }
  }

  return null;
}

/**
 * The turn's first model request could not be dispatched until the context
 * was compacted (proactive threshold or an operator-requested Compact). That
 * is an expected step of preparation, not a failure: the same activity
 * compacts and then reopens preparation for the retried request.
 */
export function compactionFirstPreparationEventPayload(durationMs: number) {
  return {
    phase: "model_preparation",
    durationMs: Math.max(0, Math.round(durationMs)),
    expectedTransition: true,
    failureCategory: "context_compaction",
    failureStage: "context_compaction",
    failureCode: "compaction_required",
    retryable: true,
  } as const;
}

/**
 * Recognize active-route transitions that cannot finish inside their
 * originating attempt. A Modal-home session may start on a Connected Machine
 * without creating or leasing its managed home box. When an explicit attach
 * clears the active pointer back to home, the pointer commit is authoritative,
 * but this attempt has no home session to serve the next sandbox operation.
 *
 * The Agents SDK may retain the typed routing error directly, through `cause`,
 * or inside an AggregateError from a parallel function-tool batch. Traverse
 * only those structural error links with a strict bound; never classify from
 * message text, which could originate in model or tool content.
 */
/**
 * Only the home resolver's positive pre-dispatch signal permits a fresh attempt.
 * The same error class can also escape AFTER a provider mutation, so neither its
 * retryable property nor message alone establishes replay safety. Inspect the
 * complete bounded SDK cause graph and let uncertain peer outcomes veto this
 * narrow recovery; unreadable or overflowing graphs fail closed.
 */
function isPreDispatchHomeBackendRecoveryRequired(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  if (!graph) return false;
  let found = false;
  try {
    for (const node of graph.keys()) {
      if (
        isRoutingMutationOutcomeUnknownError(node) ||
        isRoutingMutationOutputRejectedError(node) ||
        isRawProviderCommandOutcomeUnknown(node) ||
        isModalCommandStartOutcomeUnknownError(node) ||
        isProviderCommandObservationUnavailableError(node)
      )
        return false;
      if (node instanceof RoutingBackendRecoveryRequiredError) {
        if (
          node.op !== "resolve_home_backend" ||
          !Number.isSafeInteger(node.leaseEpoch) ||
          node.leaseEpoch < 0 ||
          !node.retryable ||
          (node.recovery !== "pending" && node.recovery !== "superseded")
        )
          return false;
        found = true;
      }
    }
  } catch {
    return false;
  }
  return found;
}

export function sandboxRouteTransitionCode(
  error: unknown,
):
  | "home_unavailable_this_turn"
  | "workspace_root_changed_this_turn"
  | "native_capabilities_changed_this_attempt"
  | "provided_session_changed_this_attempt"
  | "home_backend_recovery_pending"
  | null {
  if (isPreDispatchHomeBackendRecoveryRequired(error)) {
    return "home_backend_recovery_pending";
  }
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let inspected = 0;

  while (pending.length > 0 && inspected < 64) {
    const current = pending.shift();
    inspected += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);

    try {
      const record = current as Record<string, unknown>;
      if (
        (current instanceof SandboxCapabilitiesChangedError ||
          record.name === "SandboxCapabilitiesChangedError") &&
        record.code === "native_capabilities_changed_this_attempt"
      ) {
        return "native_capabilities_changed_this_attempt";
      }
      if (
        (current instanceof ProvidedSandboxSessionChangedError ||
          record.name === "ProvidedSandboxSessionChangedError") &&
        record.code === "provided_session_changed_this_attempt"
      ) {
        return "provided_session_changed_this_attempt";
      }
      if (
        (current instanceof ActiveBackendUnresolvableError ||
          record.name === "ActiveBackendUnresolvableError") &&
        record.code === "home_unavailable_this_turn"
      ) {
        return "home_unavailable_this_turn";
      }
      if (
        current instanceof RoutingWorkspaceRootChangedError ||
        current instanceof SelfhostedWorkspaceRootChangedError ||
        record.name === "RoutingWorkspaceRootChangedError" ||
        record.name === "SelfhostedWorkspaceRootChangedError"
      ) {
        return "workspace_root_changed_this_turn";
      }

      for (const key of ["cause", "error"] as const) {
        const nested = record[key];
        if (nested && typeof nested === "object") pending.push(nested);
      }
      if (Array.isArray(record.errors)) {
        pending.push(...record.errors.slice(0, 32));
      }
    } catch {
      // A hostile proxy or getter is not a route-transition proof.
    }
  }

  return null;
}

/** Backward-compatible name for callers/tests that only exercised the original
 * machine-to-home transition. */
export function isHomeSandboxTurnTransitionError(error: unknown): boolean {
  return sandboxRouteTransitionCode(error) === "home_unavailable_this_turn";
}

/**
 * The Agents SDK refused to start a run on the live provided session because
 * the agent's manifest conflicts with that session's. Recognized by the code
 * the patched SDK sets, through the same bounded structural links as route
 * transitions; never from message text.
 */
export function isProvidedSessionManifestRefusal(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let inspected = 0;
  while (pending.length > 0 && inspected < 64) {
    const current = pending.shift();
    inspected += 1;
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    try {
      const record = current as Record<string, unknown>;
      if (current instanceof Error && record.code === PROVIDED_SESSION_MANIFEST_REFUSED)
        return true;
      for (const key of ["cause", "error"] as const) {
        const nested = record[key];
        if (nested && typeof nested === "object") pending.push(nested);
      }
      if (Array.isArray(record.errors)) pending.push(...record.errors.slice(0, 32));
    } catch {
      // An unreadable error is not a refusal.
    }
  }
  return false;
}

/**
 * A later SDK run of this attempt (after compaction, a final-reply nudge or a
 * withdrawn handover) was refused by the live session's manifest check on a
 * real backend other than the first box the attempt reached. The session moved
 * under the attempt (a swap or a home rebound), so the same turn continues in
 * a fresh attempt, which builds its agent for the committed route.
 */
export class ProvidedSandboxSessionChangedError extends Error {
  readonly code = "provided_session_changed_this_attempt";
  readonly retryable = true;

  constructor(cause: unknown) {
    super("The live sandbox session changed during this attempt; continue in a fresh attempt.", {
      cause,
    });
    this.name = "ProvidedSandboxSessionChangedError";
  }
}

type SandboxServiceFailure = {
  code:
    | typeof SANDBOX_CAPACITY_UNAVAILABLE_CODE
    | typeof SANDBOX_SERVICE_UNAVAILABLE_CODE
    | typeof SANDBOX_SERVICE_REFUSED_CODE;
  retryable: boolean;
  message: string;
  /** An uncertain mutation outcome in the same failure: it vetoes any retry. */
  uncertain?: string;
};

/** Sibling or wrapper outcomes that forbid an automatic replay of the turn. */
function isUncertainMutationOutcome(node: unknown): boolean {
  return (
    isRoutingMutationOutcomeUnknownError(node) ||
    isRoutingMutationOutputRejectedError(node) ||
    isRawProviderCommandOutcomeUnknown(node) ||
    isModalCommandStartOutcomeUnknownError(node) ||
    isProviderCommandObservationUnavailableError(node)
  );
}

/**
 * Whether a mutation in this failure may already have taken effect. A
 * transport failing around it proves nothing about the mutation itself.
 */
export function hasUncertainMutationOutcome(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  return (graph ? [...graph.keys()] : causeChain(error)).some(isUncertainMutationOutcome);
}

/**
 * A sandbox service's typed failure at any wrapper depth: `cause` chains, the
 * agents SDK's ToolCallError (`.error`) when a lazily provisioned sandbox fails
 * inside a tool call, and AggregateError members. Compute's ComputeControlError
 * and a provider SDK's typed capacity error (E2B ServiceBusyError) count; a
 * capacity refusal wins over any other sandbox service failure in the graph.
 * Retry authority follows the error's own kind, and an uncertain mutation
 * outcome anywhere in the same graph vetoes it, as for every other recovery.
 */
export function findSandboxServiceFailure(error: unknown): SandboxServiceFailure | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const compute = nodes.filter((node): node is ComputeControlError => {
    return node instanceof ComputeControlError;
  });
  const computeCapacity = compute.find((node) => node.kind === "no_capacity");
  const providerCapacity = nodes.find(isSandboxProviderCapacityError);
  const found = computeCapacity ?? providerCapacity ?? compute[0];
  if (!found) return null;
  const message = found instanceof Error ? found.message : String(found);
  const capacity = found === computeCapacity || found === providerCapacity;
  const retryable = found instanceof ComputeControlError ? found.retryable : true;
  if (!capacity && !retryable) {
    return { code: SANDBOX_SERVICE_REFUSED_CODE, retryable: false, message };
  }
  const code = capacity ? SANDBOX_CAPACITY_UNAVAILABLE_CODE : SANDBOX_SERVICE_UNAVAILABLE_CODE;
  return { code, retryable, message, ...uncertainMutationOutcome(graph, nodes) };
}

/**
 * The sandbox backend whose fleet had no room for this failure's sandbox, as
 * the capacity line names it, or null when the failure is not a capacity
 * refusal (a typed one, as findSandboxServiceFailure finds it).
 */
export function sandboxCapacityBackend(error: unknown): "compute" | "e2b" | null {
  return sandboxCapacityRefusal(error)?.backend ?? null;
}

/**
 * The capacity line a full-fleet refusal belongs to: the backend that refused
 * and, for a compute box created at the large size, "large". The size is the
 * refused box's, not the session's: a large create that fell back to the
 * standard size, or a large session's standard box, was refused by the
 * standard fleet and waits with standard turns.
 */
export function sandboxCapacityRefusal(
  error: unknown,
): { backend: "compute" | "e2b"; size?: "large" } | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const compute = nodes.find(
    (node): node is ComputeControlError =>
      node instanceof ComputeControlError && node.kind === "no_capacity",
  );
  if (compute) {
    return compute.refusedSize === "large"
      ? { backend: "compute", size: "large" }
      : { backend: "compute" };
  }
  return nodes.some(isSandboxProviderCapacityError) ? { backend: "e2b" } : null;
}

/** The first uncertain mutation outcome in the graph; an unreadable graph is uncertain too. */
export function uncertainMutationOutcome(
  graph: Map<object, Set<object>> | null,
  nodes: unknown[],
): { uncertain?: string } {
  if (!graph) return { uncertain: "the failure's cause graph could not be read" };
  const node = nodes.find(isUncertainMutationOutcome);
  if (node === undefined) return {};
  return { uncertain: node instanceof Error ? node.message : String(node) };
}

/**
 * Platform sandbox setup failed only because the machine agent did not answer
 * (see SandboxSetupAgentUnavailableError). No model-requested command reached
 * the box, so the same turn retries with the bounded sandbox-setup recovery
 * budget. An uncertain mutation outcome in the same failure, or an unreadable
 * graph, still forbids the replay.
 */
export function sandboxSetupAgentUnavailableFailure(
  error: unknown,
): ReturnType<typeof baseAgentRunFailurePayload> | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const setup = nodes.find((node) => node instanceof SandboxSetupAgentUnavailableError);
  if (!setup) return null;
  const { uncertain } = uncertainMutationOutcome(graph, nodes);
  if (uncertain !== undefined) return null;
  return {
    error:
      "The sandbox's agent did not answer while the sandbox was being set up, and nothing the model asked for ran. The same turn will retry after a short delay.",
    code: "sandbox_command_start_unavailable",
    retryable: true,
    detail: setup.message,
  };
}

/**
 * The sandbox could not start programs (see SandboxMachineRestartingError and
 * SandboxProcessStartFailedError). A restarted box retries the same turn; any
 * other process-start failure, typed or only marked in a wrapper's text, stops
 * the turn with short copy, never the agent's raw message or command text.
 */
export function sandboxProcessStartFailure(
  error: unknown,
): ReturnType<typeof baseAgentRunFailurePayload> | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const notSaved = nodes.find((node) => node instanceof SandboxBoxNotSavedError);
  if (notSaved instanceof SandboxBoxNotSavedError) {
    return { error: notSaved.message, code: SANDBOX_PROCESS_START_FAILED_CODE, retryable: false };
  }
  const back = nodes.find((node) => node instanceof SandboxMachineBackError);
  if (back instanceof SandboxMachineBackError) {
    const { uncertain } = uncertainMutationOutcome(graph, nodes);
    if (uncertain === undefined) {
      // The box was not restarted: an ordinary sandbox wait, not a restart.
      return { error: back.message, code: "sandbox_command_start_unavailable", retryable: true };
    }
  }
  const restarting = nodes.find((node) => node instanceof SandboxMachineRestartingError);
  if (restarting instanceof SandboxMachineRestartingError) {
    const { uncertain } = uncertainMutationOutcome(graph, nodes);
    if (uncertain === undefined) {
      return {
        error: restarting.message,
        code: SANDBOX_MACHINE_RESTARTING_CODE,
        retryable: true,
      };
    }
  }
  const failed = nodes.find((node) => node instanceof SandboxProcessStartFailedError);
  if (failed instanceof SandboxProcessStartFailedError) {
    return {
      error: failed.message,
      code: SANDBOX_PROCESS_START_FAILED_CODE,
      retryable: false,
      detail: failed.detail,
    };
  }
  if (restarting || back || isSandboxProcessStartFailure(error)) {
    return {
      error:
        "The workspace machine can't start programs, so this turn stopped. Retry in a moment, or start a new chat if it keeps failing.",
      code: SANDBOX_PROCESS_START_FAILED_CODE,
      retryable: false,
      detail: sanitizeSandboxProcessStartMessage(errorMessage(error)).slice(0, 2_000),
    };
  }
  return null;
}

/** An earlier turn's credential files are still in the sandbox (see
 * RunCredentialFilesNotRemovedError): the turn stops with its own copy. */
export function runCredentialFilesNotRemovedFailure(
  error: unknown,
): ReturnType<typeof baseAgentRunFailurePayload> | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  const failed = nodes.find((node) => node instanceof RunCredentialFilesNotRemovedError);
  if (!(failed instanceof RunCredentialFilesNotRemovedError)) return null;
  return { error: failed.message, code: RUN_CREDENTIAL_FILES_NOT_REMOVED_CODE, retryable: false };
}

/**
 * The failure is the attempt that asked to replace its Modal box (see
 * SandboxMachineReplacingError), as opposed to a later attempt the same
 * rotation fenced.
 */
export function isSandboxMachineReplacing(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : [error];
  return nodes.some((node) => node instanceof SandboxMachineReplacingError);
}

const SANDBOX_FAILURE_SUBJECT = {
  [SANDBOX_CAPACITY_UNAVAILABLE_CODE]: "No sandbox capacity is available right now",
  [SANDBOX_SERVICE_UNAVAILABLE_CODE]: "The sandbox service is temporarily unavailable",
  [SANDBOX_SERVICE_REFUSED_CODE]: "The sandbox service refused to provide a sandbox for this turn",
} as const;

export function sandboxServiceFailurePayload(failure: SandboxServiceFailure) {
  const retryable = failure.retryable && failure.uncertain === undefined;
  return {
    error: `${SANDBOX_FAILURE_SUBJECT[failure.code]}. ${
      retryable
        ? "The same turn will retry after a short delay."
        : failure.uncertain !== undefined
          ? "This turn stopped without retrying because an earlier sandbox action may already have taken effect."
          : "This turn stopped without retrying."
    }`,
    code: failure.code,
    retryable,
    // Diagnostic only: the person-facing text never appends sandbox service text.
    detail:
      failure.uncertain !== undefined
        ? `${failure.uncertain} (${failure.message})`
        : failure.message,
  };
}

/** Classifier results that name the chat model or its provider. */
export const MODEL_PROVIDER_FAILURE_CODES: ReadonlySet<string> = new Set([
  "provider_unavailable",
  "provider_rate_limited",
  "provider_quota_exhausted",
]);

/** The typed host-backend refusal anywhere in an error's cause chain. */
export function findSandboxBackendNotServedError(
  error: unknown,
): SandboxBackendNotServedError | null {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === "object";) {
    if (current instanceof SandboxBackendNotServedError) return current;
    if (seen.has(current) || seen.size >= 16) return null;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A plan compute-bound refusal anywhere in an error's cause graph: `cause`
 * chains, AggregateError members, and the agents SDK's ToolCallError
 * (`.error`), since a lazily started box is refused inside a tool call.
 */
export function findSandboxOrganizationBoxLimitError(
  error: unknown,
): SandboxOrganizationBoxLimitError | null {
  const graph = structuredRecoveryCauseGraph(error);
  const nodes = graph ? [...graph.keys()] : causeChain(error);
  return (
    nodes.find(
      (node): node is SandboxOrganizationBoxLimitError =>
        node instanceof SandboxOrganizationBoxLimitError,
    ) ?? null
  );
}
