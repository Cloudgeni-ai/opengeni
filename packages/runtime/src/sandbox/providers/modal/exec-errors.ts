import { isRoutingMutationOutcomeUnknownError } from "../../routing/routing-session/errors";
import {
  ModalCommandStartNotDispatchedError,
  ModalCommandStartPreDispatchUnavailableError,
} from "../modal-command-router-wire";
import {
  hasModalCommandStartBoundary,
  hasModalCommandStartOutcomeUnknownBoundary,
  modalCommandStartHasOwnAccessor,
  modalCommandStartOwnData,
} from "../modal-command-start-errors";

const MODAL_EXEC_STDIN_WRITE_PATH =
  "/modal.task_command_router.TaskCommandRouter/TaskExecStdinWrite";

const MODAL_EXEC_ALREADY_COMPLETED_DETAILS =
  /^Exec has already completed; stdin is no longer accepting writes(?: \(Error code: [A-Z0-9]+\))?$/;

const MODAL_TASK_EXEC_START_ERROR_MAX_DEPTH = 8;

const MODAL_TASK_EXEC_START_ERROR_MAX_NODES = 64;

const MODAL_TASK_EXEC_START_ERROR_MAX_AGGREGATE_ERRORS = 32;

function modalHttpStatus(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function hasContradictoryModalHttpStatus(record: Record<string, unknown>): boolean {
  const keys = ["status", "statusCode", "httpStatus", "httpStatusCode"];
  const values = keys.map((key) => modalCommandStartOwnData(record, key));
  const response = modalCommandStartOwnData(record, "response");
  if (response && typeof response === "object") {
    values.push(...keys.map((key) => modalCommandStartOwnData(response, key)));
  }
  return values.some((value) => modalHttpStatus(value) !== null);
}

/**
 * Only the native client's pre-dispatch readiness gate proves Start was not
 * sent. Server-controlled gRPC/SDK status and DNS-looking details prove nothing.
 * Any retained or outcome-unknown routing boundary vetoes recovery even when
 * it contains a genuine pre-dispatch error among its causes.
 */
export function isModalTaskExecStartPreDispatchUnavailableError(error: unknown): boolean {
  const pending: Array<{ depth: number; value: unknown }> = [{ depth: 0, value: error }];
  const seen = new WeakSet<object>();
  let inspected = 0;
  let matchingLeaves = 0;

  while (pending.length > 0) {
    if (inspected >= MODAL_TASK_EXEC_START_ERROR_MAX_NODES) return false;
    const current = pending.shift()!;
    inspected += 1;
    if (!current.value || typeof current.value !== "object" || seen.has(current.value)) {
      return false;
    }
    if (current.depth > MODAL_TASK_EXEC_START_ERROR_MAX_DEPTH) return false;
    seen.add(current.value);

    let nested: unknown[];
    try {
      const record = current.value as Record<string, unknown>;
      if (
        [
          "cause",
          "error",
          "errors",
          "response",
          "status",
          "statusCode",
          "httpStatus",
          "httpStatusCode",
        ].some((key) => modalCommandStartHasOwnAccessor(record, key))
      )
        return false;
      if (isRoutingMutationOutcomeUnknownError(current.value)) return false;
      if (hasModalCommandStartBoundary(current.value, "outcome-unknown")) return false;
      if (current.value instanceof ModalCommandStartNotDispatchedError) return false;
      if (hasContradictoryModalHttpStatus(record)) return false;

      // This instance is created only by the client's readiness gate before
      // Start dispatch; an RPC's own status or details never enters this path.
      if (
        current.value instanceof ModalCommandStartPreDispatchUnavailableError ||
        hasModalCommandStartBoundary(current.value, "pre-dispatch-unavailable")
      ) {
        matchingLeaves += 1;
        continue;
      }

      nested = [];
      for (const key of ["cause", "error"] as const) {
        const value = modalCommandStartOwnData(record, key);
        if (value !== undefined) nested.push(value);
      }

      const errors = modalCommandStartOwnData(record, "errors");
      if (errors !== undefined) {
        if (
          !Array.isArray(errors) ||
          errors.length === 0 ||
          errors.length > MODAL_TASK_EXEC_START_ERROR_MAX_AGGREGATE_ERRORS
        ) {
          return false;
        }
        for (let index = 0; index < errors.length; index++)
          nested.push(modalCommandStartOwnData(errors, String(index)));
      }

      if (nested.length === 0) return false;
    } catch {
      return false;
    }

    if (current.depth >= MODAL_TASK_EXEC_START_ERROR_MAX_DEPTH) return false;
    for (const value of nested) {
      pending.push({ depth: current.depth + 1, value });
    }
  }

  return matchingLeaves > 0;
}

/** Any typed ambiguous Start in a bounded wrapper graph vetoes generic provider
 * retries. Its original IDs are observation authority, never replay authority. */
export function isModalCommandStartOutcomeUnknownError(error: unknown): boolean {
  return hasModalCommandStartOutcomeUnknownBoundary(error);
}

/**
 * Modal proves that the exact exec has already terminated with a typed
 * FAILED_PRECONDITION from its stdin-write RPC. Keep this deliberately
 * structural and exact: other FAILED_PRECONDITION errors are not process
 * lifetime authority.
 */
export function isModalExecAlreadyCompletedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    name?: unknown;
    path?: unknown;
    code?: unknown;
    details?: unknown;
  };
  return (
    record.name === "ClientError" &&
    record.path === MODAL_EXEC_STDIN_WRITE_PATH &&
    record.code === 9 &&
    typeof record.details === "string" &&
    MODAL_EXEC_ALREADY_COMPLETED_DETAILS.test(record.details)
  );
}

export function isModalNotFoundError(error: unknown): boolean {
  const candidate = error as {
    name?: unknown;
    code?: unknown;
  };
  // The pinned Modal SDK normalizes image/sandbox NOT_FOUND and its documented
  // FAILED_PRECONDITION alias to NotFoundError. Numeric gRPC code 5 is retained
  // for narrow adapter/fake compatibility. Never classify message text: an auth,
  // workspace, DNS, or proxy error containing "not found" is not deletion proof.
  return candidate?.name === "NotFoundError" || candidate?.code === 5;
}
