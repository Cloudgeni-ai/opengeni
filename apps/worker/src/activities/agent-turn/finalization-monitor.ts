import { turnExecutionTelemetryKey, type Observability } from "@opengeni/observability";
import type { TurnHeartbeatDetails } from "../../op-journal";
import { armTurnQuiescenceWatchdog } from "./quiescence";
import type { WarmWorkspaceSnapshotPromise } from "../../sandbox-resume/workspace-snapshot";
import type { TurnToolCancellationFence } from "@opengeni/runtime";

export const TURN_FINALIZATION_STAGES = [
  "tool_writers",
  "credential_renewals",
  "credential_cleanup",
  "quiescence_receipt",
  "event_flush",
  "provider_leases",
  "workspace_capture",
  "tool_close",
  "sandbox_provisioning",
  "sandbox_rotation",
  "workspace_snapshot",
  "sandbox_release",
] as const;
export type TurnFinalizationStage = (typeof TURN_FINALIZATION_STAGES)[number];

const INFLIGHT = {
  name: "opengeni_turn_finalization_inflight",
  help: "Physical turn finalizers currently waiting in each cleanup stage.",
};
const SLOW_STAGES = {
  name: "opengeni_turn_finalization_slow_total",
  help: "Turn cleanup stages observed to exceed thirty seconds.",
};
const initialized = new WeakSet<Observability>();
/** Entered only once the attempt is physically quiescent: what remains is a
 * database commit. Exiting the process stops nothing physical there, so its
 * stall releases just this attempt (its heartbeats stop and the engine hands
 * it to recovery) instead of draining every turn on the worker, which under a
 * saturated database only adds load. Containment stays the backstop. */
const RELEASABLE_STAGES: ReadonlySet<TurnFinalizationStage> = new Set(["quiescence_receipt"]);
function diagnose(operation: () => void): void {
  try {
    operation();
  } catch {
    // Diagnostics cannot own physical cleanup or containment.
  }
}

/** Starts only after agent execution ends. A cleanup-stage deadline never caps
 * agent work and never detaches a physical writer to manufacture quiescence. */
export function startTurnFinalizationMonitor(input: {
  observability: Observability;
  details: TurnHeartbeatDetails;
  heartbeat: (details: TurnHeartbeatDetails) => void;
  requestWorkerDrain: () => void | (() => void);
  /** Stops this activity's heartbeats for good (see RELEASABLE_STAGES). */
  releaseAttempt?: () => void;
  execution?: { workspaceId: string; sessionId: string; attemptId: string };
  timeoutMs?: number;
  slowAfterMs?: number;
  snapshotProgress?: () => WarmWorkspaceSnapshotPromise["settled"]["tarProgress"];
  outstandingWriters?: TurnToolCancellationFence["outstandingWriters"];
}) {
  const { observability, details } = input;
  // Diagnostic only: a change within this stage must not reset its deadline.
  let credentialOp: "handoff" | "clear_admission" | "clear_command" | "clear_settlement" =
    "handoff";
  const writerDetails = () => {
    const writers = input.outstandingWriters?.() ?? [];
    return writers.length
      ? {
          writerKinds: writers.map(({ kind }) => kind).join(","),
          registered: writers.reduce((total, { count }) => total + count, 0),
        }
      : {};
  };
  const correlation: { correlationId?: string } = {};
  diagnose(() => {
    if (input.execution) {
      correlation.correlationId = turnExecutionTelemetryKey(
        input.execution.workspaceId,
        input.execution.sessionId,
        input.execution.attemptId,
      );
    }
  });
  if (!initialized.has(observability)) {
    for (const stage of TURN_FINALIZATION_STAGES) {
      diagnose(() => observability.incrementGauge({ ...INFLIGHT, labels: { stage }, amount: 0 }));
      diagnose(() =>
        observability.incrementCounter({ ...SLOW_STAGES, labels: { stage }, amount: 0 }),
      );
    }
    initialized.add(observability);
  }
  let stage: TurnFinalizationStage | null = null;
  let disarm = () => {};
  let stopped = false;
  let released = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  // A contained stage holds the host's containment until it moves on: the host
  // may stop early only while every in-flight activity is such a stall.
  let releaseContainment: (() => void) | undefined;
  const leave = () => {
    disarm();
    clearTimeout(slowTimer);
    const release = releaseContainment;
    releaseContainment = undefined;
    diagnose(() => release?.());
    if (stage) {
      const previous = stage;
      diagnose(() =>
        observability.incrementGauge({ ...INFLIGHT, labels: { stage: previous }, amount: -1 }),
      );
    }
    stage = null;
  };
  return {
    /** The attempt was released: it must not heartbeat again. */
    get released() {
      return released;
    },
    credentialOperation(op: typeof credentialOp) {
      credentialOp = op;
    },
    enter(next: TurnFinalizationStage) {
      if (stopped || stage === next) return;
      leave();
      stage = next;
      details.phase = "finalizing";
      details.finalizationStage = next;
      details.finalizationStageStartedAt = new Date().toISOString();
      diagnose(() => observability.incrementGauge({ ...INFLIGHT, labels: { stage: next } }));
      // A releasable stage still stuck one more deadline after its release
      // contains the worker, so the hard bound on a stuck finalizer holds.
      const arm = (releasing: boolean): (() => void) =>
        armTurnQuiescenceWatchdog({
          enabled: true,
          ...(next === "workspace_snapshot" && input.snapshotProgress
            ? { snapshotProgress: input.snapshotProgress }
            : {}),
          ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          onTimeout: () => {
            try {
              observability.error(
                releasing
                  ? "turn finalization stalled; releasing attempt to recovery"
                  : "turn finalization stalled; containing worker",
                {
                  surface: "turn_finalization",
                  outcome: releasing ? "released" : "containment",
                  reason: next,
                  ...(next === "credential_cleanup" ? { op: credentialOp } : {}),
                  ...(next === "tool_writers" ? writerDetails() : {}),
                  ...correlation,
                },
              );
            } catch {
              // Diagnostic failure must never disable physical containment.
            }
          },
          terminateWorker: () => {
            if (releasing) {
              released = true;
              diagnose(() => input.releaseAttempt?.());
              disarm = arm(false);
              return;
            }
            const release = input.requestWorkerDrain();
            if (typeof release === "function") releaseContainment = release;
          },
        });
      disarm = arm(RELEASABLE_STAGES.has(next) && input.releaseAttempt !== undefined && !released);
      // Record the precursor while the process remains scrapeable.
      slowTimer = setTimeout(
        () =>
          diagnose(() => {
            observability.incrementCounter({ ...SLOW_STAGES, labels: { stage: next } });
            observability.warn("turn finalization is taking longer than expected", {
              surface: "turn_finalization",
              outcome: "slow",
              reason: next,
              ...(next === "credential_cleanup" ? { op: credentialOp } : {}),
              ...(next === "tool_writers" ? writerDetails() : {}),
              ...correlation,
            });
          }),
        input.slowAfterMs ?? 30_000,
      );
      slowTimer.unref?.();
      if (!released) diagnose(() => input.heartbeat(details));
    },
    stop() {
      if (stopped) return;
      stopped = true;
      leave();
    },
  };
}
