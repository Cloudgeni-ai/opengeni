import { SANDBOX_ROUTED_OPERATION_PHASES } from "@opengeni/observability";
import type { MaterializationFailureReason } from "../../materialization-verification-error";
import type { ToolCallSandboxPhase } from "../tool-call-sandbox-timing";

export type RoutingSandboxOperationObservation = {
  backend: string;
  op: string;
  /** `not_found` is a read-only probe's definite path miss; `rejected` is a
   * request the caller got wrong: a refused path, or an edit that does not fit
   * the file. Neither is a provider failure. */
  outcome: "ok" | "not_found" | "rejected" | "failed";
  durationMs: number;
  materializationFailureReason?: MaterializationFailureReason;
};

export type RoutingSandboxOperationObserver = (
  observation: RoutingSandboxOperationObservation,
) => void;

/** Settles one admitted provider call. `not_dispatched` means the call never
 * reached the provider (it was admitted, then stopped before dispatch).
 * `start`, when present, marks the moment the call is actually dispatched,
 * once the provider gate is open; it throws to refuse a call whose request
 * was stopped after its admission (while its durable admission was written,
 * or while it waited behind a capture). `signal`, when present, aborts when
 * the request stops: a call still waiting for the provider gate then stops
 * waiting and is settled `not_dispatched`. */
export type RoutingSandboxProviderCallSettle = ((
  outcome: RoutingSandboxOperationObservation["outcome"] | "not_dispatched",
) => void) & { start?: () => void; signal?: AbortSignal };

/** See `RoutingSandboxSessionDeps.admitProviderCall`. */
export type RoutingSandboxProviderCallAdmission = (
  op: string,
  options?: { backoff?: boolean },
) => Promise<RoutingSandboxProviderCallSettle>;

/** A provider-call admission taken before durable mutation admission, so its
 * backoff or refusal never holds an open admission row. The first provider
 * call of the dispatch takes it; later attempts are admitted normally. */
export type EarlyProviderCallAdmission = { take(): RoutingSandboxProviderCallSettle | undefined };

/** See `RoutingSandboxSessionDeps.trackWorkspaceMutation`. */
export type RoutingSandboxMutationTracker = <T>(work: () => Promise<T>) => Promise<T>;

export type RoutingSandboxCaptureWaitObserver = (observation: {
  backend: string;
  op: string;
  outcome: "ok" | "failed";
  durationMs: number;
  captureWaitStage: "admission" | "provider";
}) => void;

export type RoutingSandboxPhaseOutcome = "completed" | "failed";

export type RoutingSandboxWaitObservation = {
  durationMs: number;
  outcome: RoutingSandboxPhaseOutcome;
};

export type RoutingSandboxFirstOperationPhase =
  | "resolution"
  | "mutationAdmission"
  | "providerOperation"
  | "mutationSettlement"
  | "snapshotWait";

export type RoutingSandboxFirstOperationPhaseObservation = {
  durationMs: number;
  outcome: RoutingSandboxPhaseOutcome;
};

export type RoutingSandboxFirstOperationObservation = {
  op: string;
  outcome: RoutingSandboxPhaseOutcome;
  durationMs: number;
  phases: Partial<
    Record<RoutingSandboxFirstOperationPhase, RoutingSandboxFirstOperationPhaseObservation>
  >;
};

export type RoutingSandboxFirstOperationObserver = (
  observation: RoutingSandboxFirstOperationObservation,
) => void;

export type RoutingSandboxRoutedOperationObservation = RoutingSandboxFirstOperationObservation & {
  /** The backend kind the operation resolved to, when it got that far. */
  backend?: string;
};

export type RoutingSandboxRoutedOperationObserver = (
  observation: RoutingSandboxRoutedOperationObservation,
) => void;

export type RoutingSandboxFirstOperationTiming = Pick<
  RoutingSandboxFirstOperationObservation,
  "phases"
> & {
  backend?: string;
};

export const TOOL_CALL_SANDBOX_PHASE: Record<
  RoutingSandboxFirstOperationPhase,
  Exclude<ToolCallSandboxPhase, "other">
> = SANDBOX_ROUTED_OPERATION_PHASES;

/** Time `fn` as one phase of a timed operation; untimed, just run it. */
export async function timedOperationPhase<T>(
  timing: RoutingSandboxFirstOperationTiming | undefined,
  phase: RoutingSandboxFirstOperationPhase,
  fn: () => Promise<T>,
): Promise<T> {
  if (!timing) return await fn();
  const startedAt = performance.now();
  let outcome: RoutingSandboxPhaseOutcome = "failed";
  try {
    const result = await fn();
    outcome = "completed";
    return result;
  } finally {
    recordFirstOperationPhase(timing, phase, performance.now() - startedAt, outcome);
  }
}

export function recordFirstOperationPhase(
  timing: RoutingSandboxFirstOperationTiming | undefined,
  phase: RoutingSandboxFirstOperationPhase,
  durationMs: number,
  outcome: RoutingSandboxPhaseOutcome,
): void {
  if (!timing) return;
  const prior = timing.phases[phase];
  timing.phases[phase] = {
    durationMs: Math.max(0, durationMs) + (prior?.durationMs ?? 0),
    // A retried phase reports the final attempt's outcome while retaining all
    // attempt time. A terminal failure cannot be hidden by an earlier success.
    outcome,
  };
}
