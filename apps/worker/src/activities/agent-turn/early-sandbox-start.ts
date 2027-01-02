import type { Observability } from "@opengeni/observability";
import {
  recordSandboxEarlyStartMiss,
  type SandboxEarlyStartMiss,
} from "../../observability-metrics/sandbox-provision";
import { findSandboxOrganizationBoxLimitError } from "./errors/sandbox-failures";
import {
  classifySandboxLogicalProvisionFailure,
  isLazySandboxProvisionRetryable,
  turnOperationCancellationFailure,
  waitForTurnOperation,
} from "./sandbox-provision";

/** Cancellation is read from the error, not the signal: a start that failed
 * just before the turn ended is still a failure. */
function earlyStartMiss(backend: string, error: unknown): SandboxEarlyStartMiss {
  if (turnOperationCancellationFailure(error)) return { reason: "cancelled" };
  const failure = classifySandboxLogicalProvisionFailure(backend, error);
  // A plan's refusal keeps its general metric category; the log names it.
  const refusal = findSandboxOrganizationBoxLimitError(error);
  return {
    reason: failure.category,
    stage: failure.stage,
    // A transport fault's code is the provider's own diagnostic: unbounded.
    code:
      refusal?.code ??
      (failure.category === "provider_transport" ? "provider_transport_fault" : failure.code),
    expected: failure.expected,
  };
}

/**
 * Follow a box start the turn does not wait for. The returned promise is what
 * the first sandbox operation joins. The turn may never join it, so a start
 * that gives no box is reported here, once.
 */
export function joinEarlySandboxStart<T>(
  operation: Promise<T>,
  options: {
    signal: AbortSignal;
    disposeLateResult: (result: T) => Promise<void> | void;
    /** The failure is safe to retry; the next sandbox operation starts anew. */
    onRetryable: () => void;
    onReady: (result: T) => void;
    observability: Observability;
    backend: string;
    workspaceId: string;
    sessionId: string;
    attemptId: string;
    sandboxGroupId: string;
  },
): Promise<T> {
  const startedAt = performance.now();
  const joined = waitForTurnOperation(operation, options.signal, options.disposeLateResult).catch(
    (error) => {
      if (isLazySandboxProvisionRetryable(error)) options.onRetryable();
      throw error;
    },
  );
  void joined.then(
    (result) => {
      if (!options.signal.aborted) options.onReady(result);
    },
    (error: unknown) => {
      try {
        recordSandboxEarlyStartMiss(
          options.observability,
          { ...options, durationMs: performance.now() - startedAt },
          earlyStartMiss(options.backend, error),
        );
      } catch {
        // Reporting never turns a start nobody awaits into an unhandled rejection.
      }
    },
  );
  return joined;
}
