import { CancelledFailure } from "@temporalio/activity";
import { isDatabaseConnectionLoss, nestedPostgresSqlState } from "@opengeni/db";
import { errorClassName } from "../../../error-class-name";
import {
  MandatoryHistoryPersistenceError,
  type MandatoryHistoryPersistenceStage,
} from "../quiescence";

/**
 * Resolve which Codex account a turn runs on (multi-account P1): session-pin >
 * workspace-active. No rotation in P1. The selected id must still be in the
 * connected set — a disconnected pin was FK-nulled, so a stale id can't appear,
 * but we guard anyway. Returns null when there is no usable account (the turn
 * then fails with the existing relogin error path).
 */
export function isWorkerShutdownCancellation(error: unknown): boolean {
  return error instanceof CancelledFailure && error.message === "WORKER_SHUTDOWN";
}

export type SafeErrorDiagnostic = {
  errorClass: "WorkerOperationError";
  errorCode: "worker_operation_failed";
  status?: number;
  origin: "worker";
  historyPersistenceStage?: MandatoryHistoryPersistenceStage;
};

/**
 * Produce the only exception shape allowed in worker logs. It deliberately
 * excludes the arbitrary source message, stack, cause, response/request
 * bodies, and enumerable properties. Exact failure content belongs in the
 * permission-controlled session event, not stdout or telemetry.
 */
export function safeErrorDiagnostic(error: unknown): SafeErrorDiagnostic {
  const diagnostic: SafeErrorDiagnostic = {
    errorClass: "WorkerOperationError",
    errorCode: "worker_operation_failed",
    origin: "worker",
  };
  try {
    let statusSource = error;
    if (error instanceof MandatoryHistoryPersistenceError) {
      diagnostic.historyPersistenceStage = error.stage;
      statusSource = error.cause;
    }
    if (statusSource && typeof statusSource === "object") {
      const status = Number(
        (statusSource as { status?: unknown; statusCode?: unknown }).status ??
          (statusSource as { statusCode?: unknown }).statusCode,
      );
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        diagnostic.status = status;
      }
    }
  } catch {
    // Public diagnostics are best-effort and must never replace the exact
    // internal worker failure.
  }
  return diagnostic;
}

/**
 * What stopped a history write, for the worker log: the class of the error,
 * the database's error code and whether the database connection was lost. A
 * refusal of an outdated attempt, a timeout and a lost connection need
 * different follow-up, and `safeErrorDiagnostic` reports them alike.
 */
export function historyFailureCause(error: unknown): {
  causeClass?: string;
  causeSqlState?: string;
  databaseConnectionLost?: true;
} {
  try {
    const cause = error instanceof MandatoryHistoryPersistenceError ? error.cause : error;
    const causeClass = errorClassName(cause);
    const causeSqlState = nestedPostgresSqlState(cause);
    return {
      ...(causeClass ? { causeClass } : {}),
      ...(causeSqlState ? { causeSqlState } : {}),
      ...(isDatabaseConnectionLoss(cause) ? { databaseConnectionLost: true } : {}),
    };
  } catch {
    // Diagnostics never replace the original failure.
    return {};
  }
}

export function safeErrorForTelemetry(error: unknown): Error {
  const diagnostic = safeErrorDiagnostic(error);
  const safe = new Error("worker operation failed") as Error & {
    code?: string;
    status?: number;
    origin?: string;
  };
  safe.name = "WorkerOperationError";
  safe.code = diagnostic.errorCode;
  if (diagnostic.status !== undefined) safe.status = diagnostic.status;
  safe.origin = diagnostic.origin;
  return safe;
}
