import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import { type Observability, sandboxRoutedOperationMetricObserver } from "@opengeni/observability";
import type {
  EstablishedSandboxSession,
  OpStreamJournal,
  RoutingSandboxCaptureWaitObserver,
  RoutingSandboxOperationObserver,
  RoutingSandboxSessionDeps,
  SelfhostedOpObserver,
} from "@opengeni/runtime";
import type { WakeSessionWorkflowSignal } from "../activities/types";

export type RoutingWiringServices = {
  db: Database;
  settings: Settings;
  /** The events bus, for the selfhosted control-plane request/reply connection.
   *  Optional: when absent (or NATS unconfigured) a selfhosted swap target
   *  surfaces agent_offline on its first op rather than failing to build. */
  bus?: EventBus;
  /** The per-op observer wired into every selfhosted session this turn builds
   *  (out-of-band telemetry — op metrics + machine.* events). Absent ⇒ no-op. */
  onOp?: SelfhostedOpObserver;
  /** Every physical routed provider call, across cloud and selfhosted homes. */
  onSandboxOperation?: RoutingSandboxOperationObserver;
  onSandboxCaptureWait?: RoutingSandboxCaptureWaitObserver;
  /** The op-stream durable-resume journal (the Temporal adaptation from
   *  op-journal.ts): attach generation + settled-frontier persistence. Absent ⇒
   *  the runtime defaults (generation "1", no persistence) — tests / non-turn
   *  callers. Only consulted when op-stream is actually enabled for the turn. */
  opJournal?: OpStreamJournal;
  /** Durable lifecycle notification emitted only by the observer that wins the
   * exact warm-instance loss CAS. */
  onHomeSandboxLost?: (input: {
    sandboxGroupId: string;
    instanceId: string;
    leaseEpoch: number;
  }) => Promise<void>;
  /** Prepare and publish the worker's home handle. Rejection leaves the route
   * unpublished; replacement preparation must settle before the first tool op. */
  onHomeSandboxRebound?: (input: {
    established: EstablishedSandboxSession;
    leaseEpoch: number;
  }) => void | Promise<void>;
  /** Cancel bounded capture waits with the owning turn activity. */
  waitSignal?: AbortSignal;
  /** Wakes a session waiting on a background command this routing settles.
   * Absent: the periodic wake dispatcher delivers the committed wake. */
  wakeSessionWorkflow?: WakeSessionWorkflowSignal | null | undefined;
  /** Logs a refused Connected Machine authority check with the database's own
   * reason. Absent: the refusal is still thrown unchanged, just not logged.
   * When it can observe histograms, every routed operation's phases are also
   * recorded (`opengeni_sandbox_routed_operation_phase_seconds`); without it
   * the routing session records none. */
  observability?: Pick<Observability, "warn"> & Partial<Pick<Observability, "observeHistogram">>;
};

/** Phase metrics for every routed operation, where the turn has a metrics sink. */
export function routedOperationPhaseObserver(
  services: Pick<RoutingWiringServices, "observability">,
): Pick<RoutingSandboxSessionDeps, "onRoutedOperation"> {
  const observability = services.observability;
  return observability?.observeHistogram
    ? {
        onRoutedOperation: sandboxRoutedOperationMetricObserver({
          observeHistogram: observability.observeHistogram.bind(observability),
        }),
      }
    : {};
}

/** Worker-turn routing may final-ack streamed command output, so it must always
 * carry the turn's durable frontier journal. Non-turn helpers may still omit it
 * through the broader service shape above. */
export type TurnRoutingWiringServices = RoutingWiringServices & {
  opJournal: OpStreamJournal;
};

export type RoutingWiringIds = {
  workspaceId: string;
  sessionId: string;
  resourceAccountId?: string;
  resourceSubjectId?: string;
  /** Exact accepted attempt, including turns without an initiating human.
   * Every routed operation reasserts this exact accepted attempt before the
   * control-plane connection is resolved. */
  personalMachineAttempt?: {
    accountId: string;
    subjectId: string | null;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
  };
  /** Canonical turn-attempt fence used to admit persistable-home mutations.
   * Omit outside a running worker attempt; mutation hooks then remain disabled. */
  workspaceMutationFence?: {
    accountId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
  };
  homeLease?: {
    accountId: string;
    sandboxGroupId: string;
    leaseEpoch: number;
    instanceId: string;
    backend: string;
  };
  /**
   * The run's declared sandbox environment — the SAME object the turn passes to
   * `runtime.buildAgent`'s `sandboxEnvironment` and to `resumeBoxForTurn` (so the
   * group box's manifest carries it too). Threaded into a selfhosted swap target's
   * manifest so its `environment` EQUALS the turn's and the agent's manifest
   * describes the routed box. The SDK no longer refuses a run over an
   * environment difference (our agents-core patch keeps the live session's).
   * Optional → the resolver defaults to `{}`.
   */
  environment?: Record<string, string>;
  /** Attempt-local values projected only onto Connected Machine child execs. */
  transientExecEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  /**
   * Stage D machine-primary: PIN the already-established turn SelfhostedSession
   * (the `established` arg's session) for THIS machine pointer `(sandboxId, epoch)`
   * so the per-op resolver returns that SAME instance instead of building a fresh
   * one — the turn-start manifest write + per-op reads then hit ONE
   * SelfhostedSession/manifest. Set ONLY by the machine-primary establish branch
   * (where `established.session` is the SelfhostedSession bound to this pointer);
   * the group-box/swap path omits it (the default is the modal group box, and a
   * swap target is built fresh).
   */
  pinnedSelfhosted?: { sandboxId: string; epoch: number };
};
