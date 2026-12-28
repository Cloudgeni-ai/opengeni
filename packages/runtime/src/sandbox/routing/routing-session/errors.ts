import { AsyncLocalStorage } from "node:async_hooks";
import type { ActivePointer, RoutingRetainedProcess } from "./types";

export type DefaultBackendLossResult = {
  leaseEpoch: number;
  recovery: "pending" | "degraded" | "unrecoverable" | "superseded";
};

export interface RoutingTransitionEvent {
  type: "resolved" | "fenced-retry" | "epoch-changed";
  fromEpoch: number;
  toEpoch: number;
  sandboxId: string | null;
  kind: string;
}

/** Thrown when the active backend does not implement the requested op (a
 *  heterogeneous target whose surface lacks the method the caller reached for). */
export class RoutingUnsupportedError extends Error {
  readonly name = "RoutingUnsupportedError";
  constructor(op: string, kind: string) {
    super(`the active sandbox (${kind}) does not support "${op}"`);
  }
}

export class RoutingBackendRecoveryRequiredError extends Error {
  readonly name = "RoutingBackendRecoveryRequiredError";
  readonly retryable: boolean;

  constructor(
    public readonly op: string,
    public readonly leaseEpoch: number,
    public readonly recovery: DefaultBackendLossResult["recovery"],
  ) {
    super(
      `sandbox backend disappeared during ${op}; recovery is ${recovery} at epoch ${leaseEpoch}`,
    );
    this.retryable = recovery === "pending" || recovery === "superseded";
  }
}

/** The stable session object was bound to one filesystem root, then the active
 * route resolved to another. Continuing would reinterpret already-built tool
 * paths on a different machine filesystem, so the caller must start a fresh
 * attempt/request against the new route. */
export class RoutingWorkspaceRootChangedError extends Error {
  readonly name = "RoutingWorkspaceRootChangedError";
  readonly retryable = true;

  constructor(
    public readonly expectedWorkspaceRoot: string,
    public readonly actualWorkspaceRoot: string,
  ) {
    super(
      `Active sandbox workspace root changed from "${expectedWorkspaceRoot}" to "${actualWorkspaceRoot}"; continue in a fresh attempt`,
    );
  }
}

/** One API-direct request was bound to an active route, then the pointer moved
 * before a later provider dispatch. The caller must refresh route capabilities
 * rather than letting a canonical path land on a different backend. */
export class RoutingActiveRouteChangedError extends Error {
  readonly name = "RoutingActiveRouteChangedError";
  readonly retryable = true;

  constructor(
    public readonly expected: ActivePointer,
    public readonly actual: ActivePointer,
  ) {
    super("Active sandbox route changed during the request; refresh capabilities and retry");
  }
}

/** A mutating provider call was admitted but could not be settled against the
 * exact route that admitted it. The provider may have applied the effect, so the
 * proxy rejects the output and explicitly forbids an automatic replay. */
export class RoutingMutationOutcomeUnknownError extends Error {
  readonly name = "RoutingMutationOutcomeUnknownError";
  readonly retryable = false;
  readonly retainedProcess: RoutingRetainedProcess | null;

  constructor(
    public readonly op: string,
    message: string,
    options?: { cause?: unknown; retainedProcess?: RoutingRetainedProcess },
  ) {
    super(message, options);
    this.retainedProcess = options?.retainedProcess ?? null;
    const scope = mutationOutputRejection.getStore();
    if (scope && !scope.unknown) scope.unknown = this;
  }
}

/** Set while a dispatch's durable mutation admission is open (its provider
 * work runs). Provider calls admitted inside it (composite imports' nested
 * execs, retries) skip the budget's backoff so no wait holds the row open. */
export const openMutationAdmission = new AsyncLocalStorage<true>();

export const mutationOutputRejection = new AsyncLocalStorage<{
  error: RoutingMutationOutputRejectedError | null;
  unknown: Error | null;
}>();

/** The exact provider outcome was durably settled, but mutable authority
 * rejected its output. Physical certainty does not permit replay or acceptance. */
export class RoutingMutationOutputRejectedError extends Error {
  readonly name = "RoutingMutationOutputRejectedError";
  readonly code = "sandbox_mutation_output_rejected";
  readonly retryable = false;

  constructor(
    public readonly op: string,
    public readonly reasonCode: string,
    options?: { cause?: unknown },
  ) {
    super(
      `Workspace mutation "${op}" was physically settled, but its output was rejected by ${reasonCode}; the operation was not replayed`,
      options,
    );
    const scope = mutationOutputRejection.getStore();
    if (scope && !scope.error) scope.error = this;
  }
}

export function isRoutingMutationOutputRejectedError(
  error: unknown,
): error is RoutingMutationOutputRejectedError {
  try {
    return error instanceof RoutingMutationOutputRejectedError;
  } catch {
    return false;
  }
}

/** Recognize routed mutation uncertainty without allowing a hostile Proxy's
 * prototype trap to replace the original provider failure. */
export function isRoutingMutationOutcomeUnknownError(
  error: unknown,
): error is RoutingMutationOutcomeUnknownError {
  try {
    return error instanceof RoutingMutationOutcomeUnknownError;
  } catch {
    return false;
  }
}

/** An explicit process-aware operation named a numeric provider locator that
 * is not retained by this routing session. Callers must never fall back to the
 * current active pointer for such an operation. */
export class RoutingRetainedProcessNotFoundError extends Error {
  readonly name = "RoutingRetainedProcessNotFoundError";
  readonly retryable = false;

  constructor(public readonly providerSessionId: number) {
    super(`retained sandbox process ${providerSessionId} is not tracked on its original route`);
  }
}

export function renderRoutingMutationOutcomeUnknownToolResult(
  error: RoutingMutationOutcomeUnknownError,
): string {
  const locator = error.retainedProcess
    ? ` Inspect the exact invocation with write_stdin using session_id ${error.retainedProcess.providerSessionId} and empty chars.`
    : " Inspect state before deciding how to proceed.";
  return `Sandbox operation outcome unknown; the operation was not replayed. Do not blindly retry the command.${locator} Error: ${error}`;
}
