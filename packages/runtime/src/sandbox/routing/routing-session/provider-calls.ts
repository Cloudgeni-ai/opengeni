import {
  type MaterializationFailureReason,
  materializationVerificationDiagnostic,
} from "../../materialization-verification-error";
import { isCallerRequestRejection, isReadOnlyPathProbeMiss } from "../../operation-purpose";
import { withSandboxProviderOperation } from "../../provider-operation-gate";
import { SelfhostedControlError } from "../../selfhosted/control-rpc";
import { renderSelfhostedFault, selfhostedFaultContext } from "../../selfhosted/fault-rendering";
import {
  type RoutedSandboxOperationTiming,
  type ToolCallSandboxPhase,
  openRoutedSandboxOperation,
} from "../tool-call-sandbox-timing";
import { openMutationAdmission } from "./errors";
import { retainTypedMutationUncertainty } from "./mutation-outcomes";
import {
  type EarlyProviderCallAdmission,
  type RoutingSandboxFirstOperationPhase,
  type RoutingSandboxFirstOperationPhaseObservation,
  type RoutingSandboxFirstOperationTiming,
  type RoutingSandboxOperationObservation,
  type RoutingSandboxPhaseOutcome,
  type RoutingSandboxProviderCallSettle,
  type RoutingSandboxWaitObservation,
  TOOL_CALL_SANDBOX_PHASE,
} from "./observations";
import { RoutingRoutes } from "./routes";
import type { ResolvedActiveBackend } from "./types";

/** Calls the resolved machine once: admission, timing and what a fault means. @internal */
export class RoutingProviderCalls extends RoutingRoutes {
  /**
   * Run one complete routed operation, timed when the routed-operation
   * observer is set or it belongs to a timed tool call. Untimed, it runs
   * exactly as before. The timing never affects the operation.
   */
  protected async observeRoutedOperation<T>(
    op: string,
    backend: string | undefined,
    operation: (timing: RoutingSandboxFirstOperationTiming | undefined) => Promise<T>,
  ): Promise<T> {
    let callTiming: RoutedSandboxOperationTiming | undefined;
    try {
      callTiming = openRoutedSandboxOperation();
    } catch {
      callTiming = undefined;
    }
    if (!this.deps.onRoutedOperation && !callTiming) return await operation(undefined);
    const timing: RoutingSandboxFirstOperationTiming = {
      phases: {},
      ...(backend ? { backend } : {}),
    };
    const startedAt = performance.now();
    let outcome: RoutingSandboxPhaseOutcome = "failed";
    try {
      const result = callTiming
        ? await callTiming.run(async () => await operation(timing))
        : await operation(timing);
      outcome = "completed";
      return result;
    } catch (error) {
      if (isReadOnlyPathProbeMiss(op, error) || isCallerRequestRejection(op, error)) {
        outcome = "completed";
      }
      throw error;
    } finally {
      this.reportRoutedOperation(op, outcome, performance.now() - startedAt, timing, callTiming);
    }
  }

  /** Diagnostics for one complete routed operation; never affects it. */
  private reportRoutedOperation(
    op: string,
    outcome: RoutingSandboxPhaseOutcome,
    elapsedMs: number,
    timing: RoutingSandboxFirstOperationTiming,
    callTiming: RoutedSandboxOperationTiming | undefined,
  ): void {
    const durationMs = Math.max(0, elapsedMs);
    if (callTiming) {
      const phasesMs: Partial<Record<Exclude<ToolCallSandboxPhase, "other">, number>> = {};
      try {
        for (const [phase, observed] of Object.entries(timing.phases) as Array<
          [RoutingSandboxFirstOperationPhase, RoutingSandboxFirstOperationPhaseObservation]
        >) {
          const name = TOOL_CALL_SANDBOX_PHASE[phase];
          if (name) phasesMs[name] = (phasesMs[name] ?? 0) + observed.durationMs;
        }
      } catch {
        // Diagnostics never participate in routing or settlement authority.
      }
      // Always closed, so the call's busy time never stays open.
      try {
        callTiming.close({ durationMs, phasesMs });
      } catch {
        // Diagnostics never participate in routing or settlement authority.
      }
    }
    try {
      this.deps.onRoutedOperation?.({
        op,
        outcome,
        durationMs,
        phases: timing.phases,
        ...(timing.backend ? { backend: timing.backend } : {}),
      });
    } catch {
      // Diagnostics never participate in routing or settlement authority.
    }
  }

  /**
   * Admit a mutating dispatch's provider call before its durable admission,
   * so a backoff or a refusal never holds an open admission row and a refused
   * call writes none. Without a budget (or for a non-mutating dispatch) the
   * call is admitted where it is made, as before.
   */
  protected async withEarlyProviderCallAdmission<T>(
    op: string | null,
    run: (earlyAdmission: EarlyProviderCallAdmission | undefined) => Promise<T>,
  ): Promise<T> {
    const admitted = op === null ? null : await this.admitProviderCall(op);
    if (!admitted) return await run(undefined);
    let settle: RoutingSandboxProviderCallSettle | undefined = admitted;
    try {
      return await run({
        take: () => {
          const taken = settle;
          settle = undefined;
          return taken;
        },
      });
    } finally {
      // A no-op once the provider call settled it.
      admitted("not_dispatched");
    }
  }

  /** Admit one provider call through the request's budget, if it has one. A
   * call made while an enclosing durable admission is open does not back off. */
  private async admitProviderCall(op: string): Promise<RoutingSandboxProviderCallSettle | null> {
    const admit = this.deps.admitProviderCall;
    if (!admit) return null;
    return openMutationAdmission.getStore() ? await admit(op, { backoff: false }) : await admit(op);
  }

  /** Admit one physical provider call that does not go through
   * {@link invokeProviderOperation} (process cancellation and capture helpers),
   * so a direct request's budget counts and bounds it too. */
  protected async withProviderCallAdmission<T>(op: string, fn: () => Promise<T>): Promise<T> {
    const settle = await this.admitProviderCall(op);
    let outcome: RoutingSandboxOperationObservation["outcome"] | "not_dispatched" =
      "not_dispatched";
    try {
      // The request may have stopped after this call was admitted: then it
      // never reaches the provider, and its failure count starts here.
      settle?.start?.();
      outcome = "failed";
      const result = await fn();
      outcome = "ok";
      return result;
    } finally {
      try {
        settle?.(outcome);
      } catch {
        // Admission bookkeeping never changes the provider result.
      }
    }
  }

  protected observeCaptureWait(
    op: string,
    backend: ResolvedActiveBackend,
    captureWaitStage: "admission" | "provider",
    observation: RoutingSandboxWaitObservation,
  ): void {
    try {
      this.deps.onCaptureWait?.({
        backend: backend.kind,
        op,
        outcome: observation.outcome === "completed" ? "ok" : "failed",
        durationMs: observation.durationMs,
        captureWaitStage,
      });
    } catch {
      // Capture admission and provider execution never depend on telemetry.
    }
  }

  protected async invokeProviderOperation<T>(
    op: string,
    backend: ResolvedActiveBackend,
    fn: () => Promise<T>,
    onCaptureWait?: (observation: RoutingSandboxWaitObservation) => void,
    admitted?: RoutingSandboxProviderCallSettle,
  ): Promise<T> {
    // Admission runs before the call is timed or observed: a refused call
    // never reached the provider and is no provider failure. A mutating
    // dispatch was admitted before its durable admission already.
    const settleAdmission = admitted ?? (await this.admitProviderCall(op));
    const startedAt = performance.now();
    let outcome: RoutingSandboxOperationObservation["outcome"] = "failed";
    let materializationFailureReason: MaterializationFailureReason | undefined;
    // Until the gate opens the call has not been dispatched: a call stopped
    // while it waits (or refused at `start`) never reached the provider.
    let dispatched = false;
    let refused = false;
    // The call starts once the provider gate is open (it may have waited
    // behind a capture): it is counted against the failures from then, and
    // refused there if its request stopped in the meantime.
    const dispatch = async (): Promise<T> => {
      try {
        settleAdmission?.start?.();
      } catch (error) {
        refused = true;
        throw error;
      }
      dispatched = true;
      return await fn();
    };
    try {
      const result = await withSandboxProviderOperation(
        backend.session,
        dispatch,
        onCaptureWait,
        settleAdmission?.signal,
      );
      outcome = "ok";
      return result;
    } catch (error) {
      if (!dispatched) refused = true;
      if (refused) throw error;
      retainTypedMutationUncertainty(error);
      materializationFailureReason = materializationVerificationDiagnostic(error)?.reason;
      if (isReadOnlyPathProbeMiss(op, error)) {
        outcome = "not_found";
      } else if (isCallerRequestRejection(op, error)) {
        outcome = "rejected";
      }
      throw error;
    } finally {
      try {
        settleAdmission?.(refused ? "not_dispatched" : outcome);
      } catch {
        // Admission bookkeeping never changes the provider result.
      }
      // A refused call never reached the provider: it is no provider outcome.
      if (!refused) {
        try {
          this.deps.onOperation?.({
            backend: backend.kind,
            op,
            outcome,
            durationMs: Math.max(0, performance.now() - startedAt),
            ...(materializationFailureReason ? { materializationFailureReason } : {}),
          });
        } catch {
          // Telemetry is never part of provider or durable-settlement authority.
        }
      }
    }
  }

  /**
   * The failure-visibility boundary for the `exec_command` SDK capability tool — the
   * dominant fault surface, and the one whose thrown `SelfhostedControlError` reaches
   * the model wrapped by the SDK's generic tool-error function as
   * "…Please try again. Error: …" — actively wrong for a machine that is offline, a
   * consent that is not granted, or an oversized reply. Since the SDK closure-captures
   * its `errorFunction` (there is no seam to attach one to its internally-built tools),
   * we render the fault into the doctrine's four fields HERE and return it as the
   * tool's string result — legible, in-band, and free of the misleading wrapper.
   * (`apply_patch` already surfaces `error.message` via the SDK's own catch; the
   * skills / `view_image` tools consume their session methods internally, so they are
   * rendered elsewhere or left to their own SDK renderers — not this string boundary.)
   *
   * A FENCE error is re-thrown, NEVER rendered: `dispatch` already retries it against
   * a re-resolved backend, and a fence that escapes retries is a routing condition the
   * turn handles, not a model-facing fault. Any non-selfhosted error (a Modal fault, a
   * `RoutingUnsupportedError`) is re-thrown unchanged.
   */
  protected renderSelfhostedFaultOrThrow(error: unknown, backendKind?: string): string {
    if (error instanceof SelfhostedControlError && !error.fenced) {
      return renderSelfhostedFault(error, selfhostedFaultContext(backendKind));
    }
    throw error;
  }
}
