import { isDeepStrictEqual } from "node:util";
// apps/worker/src/sandbox-routing.ts — wire the agent-loop-free routing proxy
// (`@opengeni/runtime` RoutingSandboxSession + makeActiveBackendResolver) to the
// real DB pointer + the live NATS control plane for the WORKER TURN path (M7).
//
// The turn resumes its group box by id (resumeBoxForTurn) and injects it
// NON-OWNED into the run. With hot-swap, the injected `session` must be the
// STABLE routing proxy: the SDK binds to it ONCE and calls its
// methods per tool call; the proxy re-reads `(active_sandbox_id, active_epoch)`
// per op and dispatches to the currently-active backend (the group Modal box by
// default, or a swap target — a sibling Modal box or a selfhosted machine).
//
// The glue here is the DB-coupled half the leaf cannot own (the leaf must stay
// agent-loop-free + db-free): readActiveSandbox (the pointer), getSandbox (the
// target lookup), and the selfhosted ControlRpc built over the events bus's NATS
// request/reply connection.

import {
  sandboxLifecycleTransitionWaitMs,
  sandboxProviderMaxRemainingLifetimeMs,
  type Settings,
} from "@opengeni/config";
import {
  agentBackgroundCommandDeps,
  backgroundCommandWakeSender,
  captureConnectedCommandOutput,
  directRequestInternalJobCustody,
} from "@opengeni/core";
export { agentBackgroundCommandDeps, captureConnectedCommandOutput } from "@opengeni/core";
import {
  createProviderCommandRetainer,
  getRetainedProviderCommand,
  supervisedCommandProtocolReady,
} from "@opengeni/db/retained-provider-commands";
import {
  adoptConnectedMachineSessionBackgroundCommand,
  adoptManagedSessionBackgroundCommand,
  advanceWorkspaceGenerationForRetainedProcess,
  retainedProviderCommandPersistence,
  advanceWorkspaceGeneration,
  findRunningSessionBackgroundProcess,
  getRetainedProcess,
  retainWorkspaceMutationProcess,
  retainedProcessSettlementIdentity,
  settleConnectedMachineSessionBackgroundCommand,
  settleRetainedProcess,
  signalBackgroundCommandWakes,
  verifyRetainedProcessMutationSettlement,
  verifyWorkspaceMutationSettlement,
  getSandbox,
  getSandboxForAttempt,
  getLiveEnrollmentConnection,
  markWarmLeaseInstanceLost,
  readLease,
  readActiveSandbox,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  resolvePersonalMachineConnectionForAttempt,
  safeDatabaseErrorFacts,
  SandboxRetainedProcessPromotionFencedError,
  SandboxRetainedProcessTerminalError,
  SandboxWorkspaceMutationOutputRejectedError,
  type Database,
  type EnrollmentRecord,
  type SandboxWorkspaceMutationAdmission,
} from "@opengeni/db";
import { observeSessionBackgroundCommandCompletion } from "@opengeni/db/session-background-commands";
import { appendSessionCommandOutput } from "@opengeni/db/session-command-output";
import type { EventBus } from "@opengeni/events";
import { sandboxRoutedOperationMetricObserver, type Observability } from "@opengeni/observability";
import { publishDurableSessionEvents } from "./session-event-fanout";
import {
  buildSelfhostedBackendSession,
  ActiveBackendUnresolvableError,
  establishSandboxSessionFromEnvelope,
  isProviderSandboxGoneDuringRoutedOperation,
  isProviderSandboxNotFoundError,
  isInSandboxSupervisedProcess,
  makeActiveBackendResolver,
  NatsControlRpc,
  NatsOpStreamTransport,
  PROVIDER_REGISTRY,
  RoutingBackendRecoveryRequiredError,
  RoutingSandboxSession,
  RoutingMutationOutputRejectedError,
  resolveModalCheckpointProviderBindingForSession,
  resolveConnectedMachineWorkspaceRoot,
  sandboxProviderInstanceIdFromEnvelope,
  sandboxBackendForSdkBackendId,
  verifySandboxExecReadiness,
  type ControlRpc,
  type EstablishedSandboxSession,
  type NatsRequestConnection,
  type RoutableBackendSession,
  type RoutableSandbox,
  type ResolvedActiveBackend,
  type RoutingMutationSettlementResult,
  type RoutingSandboxFirstOperationObserver,
  type RoutingSandboxOperationObserver,
  type RoutingSandboxSessionDeps,
  type RoutingSandboxCaptureWaitObserver,
  type RoutingSandboxWaitObservation,
  type RoutingRetainedProcess,
  type RoutingRetainedProcessAdoption,
  type RoutingRetainedProcessTerminalProof,
  type SelfhostedOpObserver,
  type SelfhostedConnectionBinding,
  type SelfhostedRelayConfig,
  type OpStreamJournal,
  type SelfhostedOpStreamDeps,
} from "@opengeni/runtime";
import { sandboxLeaseHolderIdForAttempt } from "./sandbox-resume";
import type { WakeSessionWorkflowSignal } from "./activities/types";

/** The routing proxy's placeholder backend before a lazy turn's first
 * operation provisions the real box. */
export const UNPROVISIONED_BACKEND_KIND = "unprovisioned";

const retainWorkspaceProviderCommand = createProviderCommandRetainer(
  retainWorkspaceMutationProcess,
  (error) => (error instanceof SandboxRetainedProcessPromotionFencedError ? error.process : null),
);

type PersistableMutationAdmission = {
  admission: SandboxWorkspaceMutationAdmission;
  providerBinding: Awaited<
    ReturnType<typeof resolveModalCheckpointProviderBindingForSession>
  > | null;
};

function admittedCommandHandle(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  return (value as PersistableMutationAdmission).admission?.workspaceGeneration;
}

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
function routedOperationPhaseObserver(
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
type TurnRoutingWiringServices = RoutingWiringServices & {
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

/** Map the deployment relay URL to the leaf's `SelfhostedRelayConfig` shape
 *  (host/port/tls). M8 wires the real relay; until then a configured/placeholder
 *  host yields a well-formed stream-URL shape behind `resolveExposedPort`. */
export function relayConfigFromSettings(settings: Settings): SelfhostedRelayConfig {
  const raw = settings.selfhostedRelayUrl?.trim();
  if (!raw) {
    return { host: "relay.opengeni.local", port: 443, tls: true };
  }
  try {
    const url = new URL(raw.includes("://") ? raw : `wss://${raw}`);
    const tls = url.protocol === "wss:" || url.protocol === "https:";
    const port = url.port ? Number(url.port) : tls ? 443 : 80;
    return { host: url.hostname, port, tls };
  } catch {
    return { host: raw, port: 443, tls: true };
  }
}

/** The selfhosted CONTROL vs EXEC op deadlines for a turn, from settings. Control
 *  ops (ping/fs/desktop/pty) stay on the short timeout so machine liveness is never
 *  masked by a slow op; exec has its own setting and defaults to no duration wall.
 *  Threaded into every turn-path session build + resolver. */
export function selfhostedTimeoutsFromSettings(settings: Settings): {
  timeoutMs: number;
  execTimeoutMs: number;
} {
  return {
    timeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
    execTimeoutMs: settings.sandboxSelfhostedExecTimeoutMs,
  };
}

/** The same split deadlines shaped for `makeActiveBackendResolver`'s dep names
 *  (`selfhostedTimeoutMs` / `selfhostedExecTimeoutMs`), for a swap/pin target. */
function selfhostedResolverTimeouts(settings: Settings): {
  selfhostedTimeoutMs: number;
  selfhostedExecTimeoutMs: number;
} {
  const { timeoutMs, execTimeoutMs } = selfhostedTimeoutsFromSettings(settings);
  return {
    selfhostedTimeoutMs: timeoutMs,
    selfhostedExecTimeoutMs: execTimeoutMs,
  };
}

type HomeRouteLeaseIdentity = {
  accountId: string;
  sandboxGroupId: string;
  backend: string;
};

type HomeRouteResolutionIds = HomeRouteLeaseIdentity & {
  workspaceId: string;
  sessionId: string;
};

type HomeRouteRecovery = "pending" | "degraded" | "unrecoverable" | "superseded";

/**
 * Translate the durable lease/recovery state into the typed disposition the
 * routing proxy exposes when the home cannot be safely resumed. A route repair
 * must never fall back to the old in-memory provider handle when the lease is
 * warming, restoring, unverifiable, or otherwise inconsistent.
 */
function homeRouteRecoveryDisposition(
  lease: Awaited<ReturnType<typeof readLease>>,
): HomeRouteRecovery {
  if (!lease) return "unrecoverable";
  if (lease.liveness === "warming") return "pending";
  if (lease.liveness === "draining") return "superseded";
  if (
    lease.recovery.restore.status === "pending" ||
    lease.recovery.restore.status === "restoring" ||
    lease.recovery.restore.status === "verifying"
  ) {
    return "pending";
  }
  if (
    lease.recovery.restore.status === "degraded" ||
    lease.recovery.workspace.status === "degraded" ||
    lease.recovery.archive.status === "unverified" ||
    lease.recovery.archive.status === "invalid"
  ) {
    return "degraded";
  }
  return "unrecoverable";
}

function homeRouteRecoveryError(
  lease: Awaited<ReturnType<typeof readLease>>,
  fallbackEpoch: number,
): RoutingBackendRecoveryRequiredError {
  return new RoutingBackendRecoveryRequiredError(
    "resolve_home_backend",
    lease?.leaseEpoch ?? fallbackEpoch,
    homeRouteRecoveryDisposition(lease),
  );
}

export function providerIdentityFromResumeState(
  resumeState: Record<string, unknown>,
): string | null {
  return sandboxProviderInstanceIdFromEnvelope(resumeState);
}

/**
 * Resolve the current durable home identity after the route epoch changes.
 *
 * Same-target attach/repair can replace the provider instance while a worker
 * turn still holds the stable routing proxy. The proxy must therefore resume
 * the lease's CURRENT identity, not reuse the object captured at turn start.
 * This seam is deliberately resume-only: lease election/rematerialization is
 * owned by the API/lease state machine, and a routed tool call must never create
 * a rival provider or replay an ambiguous mutation.
 */
async function resolveCurrentHomeBackend(
  services: RoutingWiringServices,
  ids: HomeRouteResolutionIds,
  established: EstablishedSandboxSession,
): Promise<ResolvedActiveBackend> {
  const lease = await readLease(services.db, ids.workspaceId, ids.sandboxGroupId);
  const fallbackEpoch = lease?.leaseEpoch ?? 0;
  if (
    !lease ||
    lease.liveness !== "warm" ||
    lease.recovery.provider.status !== "exists" ||
    lease.instanceId === null ||
    lease.recovery.provider.instanceId !== lease.instanceId ||
    lease.recovery.workspace.status !== "ready" ||
    (lease.recovery.restore.status !== "not_required" && lease.recovery.restore.status !== "ready")
  ) {
    throw homeRouteRecoveryError(lease, fallbackEpoch);
  }

  // A route epoch can advance without a provider replacement. Reuse the exact
  // established handle only when its identity still equals the durable one.
  if (lease.instanceId === established.instanceId) {
    await services.onHomeSandboxRebound?.({
      established,
      leaseEpoch: lease.leaseEpoch,
    });
    return {
      session: established.session as RoutableBackendSession,
      sandboxId: null,
      kind: established.backendId,
      leaseEpoch: lease.leaseEpoch,
      providerInstanceId: lease.instanceId,
    };
  }

  const resumeState = lease.resumeState;
  const durableResumeBackend = lease.resumeBackendId ?? lease.backend ?? ids.backend;
  const resumeBackend = sandboxBackendForSdkBackendId(durableResumeBackend) ?? durableResumeBackend;
  if (
    !resumeState ||
    resumeBackend !== ids.backend ||
    providerIdentityFromResumeState(resumeState) !== lease.instanceId
  ) {
    throw homeRouteRecoveryError(lease, lease.leaseEpoch);
  }

  let rebound: EstablishedSandboxSession;
  try {
    rebound = await establishSandboxSessionFromEnvelope(services.settings, resumeState, {
      sessionId: ids.sessionId,
      recovery: "resume-only",
      backendOverride: resumeBackend as never,
    });
    // A resumed handle is not enough evidence for the route to use it. Keep the
    // same bounded readiness gate used before publishing a Modal lease warm.
    await verifySandboxExecReadiness(rebound);
  } catch (error) {
    if (!isProviderSandboxNotFoundError(resumeBackend, error)) {
      // The durable identity is present, but a transient resume/provider error
      // did not prove the box gone. Keep the lease untouched and make the next
      // independent route operation retry the resume; never use the old handle.
      throw new RoutingBackendRecoveryRequiredError(
        "resolve_home_backend",
        lease.leaseEpoch,
        "pending",
      );
    }
    const marked = await markWarmLeaseInstanceLost(services.db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.sandboxGroupId,
      expectedEpoch: lease.leaseEpoch,
      expectedInstanceId: lease.instanceId,
      expectedBackend: lease.backend,
      diagnostic: "provider_not_found_during_home_route_rebind",
      providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
        services.settings,
        lease.backend as Settings["sandboxBackend"],
      ),
    });
    if (marked.status === "marked") {
      await publishDurableSessionEvents(
        services.bus,
        ids.workspaceId,
        marked.backgroundCommandEvents,
      );
      await services.onHomeSandboxLost?.({
        sandboxGroupId: ids.sandboxGroupId,
        instanceId: lease.instanceId,
        leaseEpoch: marked.lease.leaseEpoch,
      });
      await signalBackgroundCommandWakes(
        marked.backgroundCommandWakes,
        backgroundCommandWakeSender(services.wakeSessionWorkflow),
      );
    }
    throw new RoutingBackendRecoveryRequiredError(
      "resolve_home_backend",
      marked.lease?.leaseEpoch ?? lease.leaseEpoch,
      marked.status === "stale" ? "superseded" : homeRouteRecoveryDisposition(marked.lease),
    );
  }

  // The provider identity must agree with the exact durable lease row before
  // any caller can publish or route through this rebound handle. A mismatch is
  // unverifiable local state, not permission to try the old handle.
  const reboundBackend = sandboxBackendForSdkBackendId(rebound.backendId) ?? rebound.backendId;
  if (rebound.instanceId !== lease.instanceId || reboundBackend !== resumeBackend) {
    throw homeRouteRecoveryError(lease, lease.leaseEpoch);
  }
  await services.onHomeSandboxRebound?.({
    established: rebound,
    leaseEpoch: lease.leaseEpoch,
  });
  // Keep the resolver's mutable home reference on the latest verified handle so
  // a later route epoch does not resume the same replacement again. This is only
  // a worker-side handle update; the SDK-facing RoutingSandboxSession remains the
  // stable object returned below and is never replaced.
  Object.assign(established, rebound);
  return {
    session: rebound.session as RoutableBackendSession,
    sandboxId: null,
    kind: rebound.backendId,
    leaseEpoch: lease.leaseEpoch,
    providerInstanceId: lease.instanceId,
  };
}

function beforePersistableHomeMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
  home: { accountId: string; sandboxGroupId: string; backend: string } | undefined,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      onCaptureWait?: (observation: RoutingSandboxWaitObservation) => void;
    }) => Promise<PersistableMutationAdmission | null>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!home || !fence) return undefined;
  return async ({ op, backend, onCaptureWait }) => {
    // A connected-machine target is intentionally non-persistable: its writes
    // do not dirty the session home's archive. Exact home identity metadata is
    // present only on a verified durable home route.
    if (
      backend.sandboxId !== null ||
      backend.leaseEpoch === undefined ||
      backend.providerInstanceId === undefined
    ) {
      return null;
    }
    const providerBinding =
      home.backend === "modal"
        ? await resolveModalCheckpointProviderBindingForSession(services.settings, backend.session)
        : null;
    const admission = await advanceWorkspaceGeneration(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      turnId: fence.turnId,
      executionGeneration: fence.executionGeneration,
      attemptId: fence.attemptId,
      holderId: sandboxLeaseHolderIdForAttempt(fence.attemptId),
      sandboxGroupId: home.sandboxGroupId,
      expectedEpoch: backend.leaseEpoch,
      expectedInstanceId: backend.providerInstanceId,
      operation: op,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(services.settings),
      ...(services.waitSignal ? { waitSignal: services.waitSignal } : {}),
      ...(onCaptureWait ? { onCaptureWait } : {}),
    });
    return { admission, providerBinding };
  };
}

function afterPersistableHomeMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
  home: { accountId: string; sandboxGroupId: string; backend: string } | undefined,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      admission: unknown;
      outcome: "resolved" | "rejected" | "outcome_unknown";
      result?: unknown;
      retainedProcess?: RoutingRetainedProcess;
    }) => Promise<void | RoutingMutationSettlementResult>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!home || !fence) return undefined;
  return async ({ op, backend, admission, outcome, retainedProcess }) => {
    if (
      backend.sandboxId !== null ||
      backend.leaseEpoch === undefined ||
      backend.providerInstanceId === undefined ||
      !admission ||
      typeof admission !== "object"
    ) {
      return;
    }
    const boundAdmission = admission as Partial<PersistableMutationAdmission>;
    const exactAdmission = boundAdmission.admission;
    if (
      !exactAdmission ||
      typeof exactAdmission.id !== "string" ||
      typeof exactAdmission.workspaceGeneration !== "number" ||
      !("providerBinding" in boundAdmission)
    ) {
      throw new Error("Persistable home mutation settlement lacked its bound admission");
    }
    if ((outcome === "resolved" || outcome === "outcome_unknown") && retainedProcess) {
      try {
        await retainWorkspaceProviderCommand(services.db, {
          accountId: fence.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          processId: retainedProcess.id,
          providerSessionId: retainedProcess.providerSessionId,
          ...(retainedProcess.providerCommand
            ? { providerCommand: retainedProcess.providerCommand }
            : {}),
          admissionId: exactAdmission.id,
          admittedWorkspaceGeneration: exactAdmission.workspaceGeneration,
          operation: op,
          providerBinding: boundAdmission.providerBinding ?? null,
          inSandboxSupervisor: isInSandboxSupervisedProcess(
            backend.session,
            retainedProcess.providerSessionId,
          ),
          owner: {
            kind: "turn",
            turnId: fence.turnId,
            executionGeneration: fence.executionGeneration,
            attemptId: fence.attemptId,
            holderId: sandboxLeaseHolderIdForAttempt(fence.attemptId),
            sandboxGroupId: home.sandboxGroupId,
            expectedEpoch: backend.leaseEpoch,
            expectedInstanceId: backend.providerInstanceId,
            routeKind: exactAdmission.routeKind,
            routeTargetId: exactAdmission.routeTargetId,
            routeEpoch: exactAdmission.routeEpoch,
          },
        });
      } catch (error) {
        if (!(error instanceof SandboxRetainedProcessPromotionFencedError)) throw error;
        const durable = error.process;
        if (
          durable.id !== retainedProcess.id ||
          durable.providerSessionId !== retainedProcess.providerSessionId ||
          durable.sessionId !== ids.sessionId ||
          durable.sandboxGroupId !== home.sandboxGroupId ||
          durable.parentAdmissionId !== exactAdmission.id ||
          durable.leaseEpoch !== backend.leaseEpoch ||
          durable.providerInstanceId !== backend.providerInstanceId ||
          durable.routeKind !== exactAdmission.routeKind ||
          durable.routeTargetId !== exactAdmission.routeTargetId ||
          durable.routeEpoch !== exactAdmission.routeEpoch ||
          durable.state !== "active"
        ) {
          throw new Error("Durable retained-process promotion returned a mismatched identity", {
            cause: error,
          });
        }
        return {
          status: "retained_process_durable_output_rejected",
          retainedProcess: {
            id: durable.id,
            providerSessionId: durable.providerSessionId,
          },
        };
      }
      return;
    }
    if (outcome === "outcome_unknown")
      throw new Error("Outcome-unknown command settlement requires its exact retained invocation");
    try {
      await verifyWorkspaceMutationSettlement(services.db, {
        accountId: fence.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        turnId: fence.turnId,
        executionGeneration: fence.executionGeneration,
        attemptId: fence.attemptId,
        holderId: sandboxLeaseHolderIdForAttempt(fence.attemptId),
        sandboxGroupId: home.sandboxGroupId,
        expectedEpoch: backend.leaseEpoch,
        expectedInstanceId: backend.providerInstanceId,
        admission: exactAdmission,
        operation: op,
        outcome,
      });
    } catch (error) {
      if (
        error instanceof SandboxWorkspaceMutationOutputRejectedError &&
        error.matchesPhysicalSettlement({
          accountId: fence.accountId,
          workspaceId: ids.workspaceId,
          admission: exactAdmission,
          operation: op,
          outcome,
        })
      ) {
        throw new RoutingMutationOutputRejectedError(op, error.code, { cause: error });
      }
      throw error;
    }
  };
}

function beforeRetainedProcessMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
    }) => Promise<SandboxWorkspaceMutationAdmission>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ op, process }) =>
    await advanceWorkspaceGenerationForRetainedProcess(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
      operation: op,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(services.settings),
      ...(services.waitSignal ? { waitSignal: services.waitSignal } : {}),
    });
}

function afterRetainedProcessMutation(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      op: string;
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
      admission: unknown;
      outcome: "resolved" | "rejected";
      result?: unknown;
    }) => Promise<void>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ op, process, admission, outcome }) => {
    if (
      !admission ||
      typeof admission !== "object" ||
      typeof (admission as Partial<SandboxWorkspaceMutationAdmission>).id !== "string" ||
      typeof (admission as Partial<SandboxWorkspaceMutationAdmission>).workspaceGeneration !==
        "number"
    ) {
      throw new Error("Retained-process mutation settlement lacked its exact admission");
    }
    try {
      await verifyRetainedProcessMutationSettlement(services.db, {
        accountId: fence.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        processId: process.id,
        admission: admission as SandboxWorkspaceMutationAdmission,
        operation: op,
        outcome,
      });
    } catch (error) {
      if (
        error instanceof SandboxWorkspaceMutationOutputRejectedError &&
        error.matchesPhysicalSettlement({
          accountId: fence.accountId,
          workspaceId: ids.workspaceId,
          admission: admission as SandboxWorkspaceMutationAdmission,
          operation: op,
          outcome,
        })
      ) {
        if (error.retainedProcessTerminal) {
          // Another authority (the reaper's exact-proof reconciliation) settled
          // this retained process terminal between admission and settlement.
          // The admission is physically settled and its output stays rejected;
          // surface the durable terminal truth so routing reports completion
          // instead of failing the turn. Nothing is replayed.
          throw new SandboxRetainedProcessTerminalError(
            error.retainedProcessTerminal.state,
            error.retainedProcessTerminal.exitCode,
          );
        }
        throw new RoutingMutationOutputRejectedError(op, error.code, { cause: error });
      }
      throw error;
    }
  };
}

function captureRetainedProcessOutputForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
) {
  const accountId = ids.workspaceMutationFence?.accountId;
  if (!accountId) return undefined;
  return async ({
    process,
    chunkId,
    chunk,
    stream,
    streamFidelity,
  }: {
    process: RoutingRetainedProcess;
    chunkId: string;
    chunk: string;
    stream: "stdout" | "stderr";
    streamFidelity: "separate" | "merged";
  }) => {
    const events = await appendSessionCommandOutput(services.db, {
      accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      commandId: process.id,
      chunkId,
      chunk,
      stream,
      streamFidelity,
    });
    if (events.length && services.bus)
      await services.bus.publish(ids.workspaceId, ids.sessionId, events).catch(() => undefined);
  };
}

function observeRetainedProcessTerminalForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
) {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ process }: { process: RoutingRetainedProcess }) => {
    await observeSessionBackgroundCommandCompletion(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      commandId: process.id,
    });
  };
}

function settleRetainedProcessForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
      proof: RoutingRetainedProcessTerminalProof;
    }) => Promise<void>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ backend, process, proof }) => {
    const durable = await getRetainedProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    if (
      !durable ||
      durable.providerSessionId !== process.providerSessionId ||
      durable.providerBackend !== (sandboxBackendForSdkBackendId(backend.kind) ?? backend.kind) ||
      durable.providerInstanceId !== backend.providerInstanceId ||
      durable.leaseEpoch !== backend.leaseEpoch ||
      durable.routeKind !== (backend.sandboxId === null ? "home" : "active") ||
      durable.routeTargetId !== backend.sandboxId ||
      durable.routeEpoch !== backend.activeEpoch
    ) {
      throw new Error("Retained-process settlement lost its exact durable backend identity");
    }
    const settlement = await settleRetainedProcess(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
      expected: retainedProcessSettlementIdentity(durable),
      outcome: proof.outcome,
      exitCode: proof.exitCode,
      reason: proof.reason,
      idleGraceMs: services.settings.sandboxIdleGraceMs,
    });
    if (settlement.process.state === "active") {
      throw new Error("Retained-process settlement returned an active durable process");
    }
    if (settlement.backgroundCommandEvents.length > 0 && services.bus) {
      await services.bus
        .publish(ids.workspaceId, ids.sessionId, settlement.backgroundCommandEvents)
        .catch(() => undefined);
    }
    await signalBackgroundCommandWakes(
      settlement.backgroundCommandWakes,
      backgroundCommandWakeSender(services.wakeSessionWorkflow),
    );
  };
}

/** Cleanup can observe the independently settled row even when this worker's
 * pending output receipt or original provider transport can no longer advance. */
function isRetainedProcessSettledForTurn(services: RoutingWiringServices, ids: RoutingWiringIds) {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({
    backend,
    process,
  }: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
  }): Promise<boolean> => {
    const durable = await getRetainedProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    if (
      !durable ||
      durable.state === "active" ||
      durable.providerSessionId !== process.providerSessionId ||
      durable.providerBackend !== (sandboxBackendForSdkBackendId(backend.kind) ?? backend.kind) ||
      durable.providerInstanceId !== backend.providerInstanceId ||
      durable.leaseEpoch !== backend.leaseEpoch ||
      durable.routeKind !== (backend.sandboxId === null ? "home" : "active") ||
      durable.routeTargetId !== backend.sandboxId ||
      durable.routeEpoch !== backend.activeEpoch
    )
      return false;
    if (process.providerCommand) {
      // The general process projection deliberately omits the provider locator.
      // Load its immutable identity through the exact protected persistence seam.
      const command = await retainedProviderCommandPersistence(services.db, {
        accountId: fence.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        processId: process.id,
      }).load();
      if (
        !command ||
        command.kind !== process.providerCommand.kind ||
        command.execId !== process.providerCommand.execId ||
        command.taskId !== process.providerCommand.taskId ||
        command.sandboxId !== process.providerCommand.sandboxId ||
        Boolean(command.pty) !== Boolean(process.providerCommand.pty) ||
        (command.kind === "modal-router-v1" &&
          process.providerCommand.kind === "modal-router-v1" &&
          !isDeepStrictEqual(command.supervision, process.providerCommand.supervision))
      )
        return false;
    }
    // Terminal rows are written only through proof-gated physical settlement.
    return true;
  };
}

function adoptRetainedProcessAsBackgroundCommandForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
):
  | ((input: {
      backend: ResolvedActiveBackend;
      process: RoutingRetainedProcess;
      command?: string | undefined;
      processGroupMarker?: string | undefined;
    }) => Promise<void>)
  | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  return async ({ backend, process, command, processGroupMarker }) => {
    const durable = await getRetainedProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    if (
      !durable ||
      durable.providerSessionId !== process.providerSessionId ||
      durable.providerBackend !== (sandboxBackendForSdkBackendId(backend.kind) ?? backend.kind) ||
      durable.providerInstanceId !== backend.providerInstanceId ||
      durable.leaseEpoch !== backend.leaseEpoch ||
      durable.routeKind !== (backend.sandboxId === null ? "home" : "active") ||
      durable.routeTargetId !== backend.sandboxId ||
      durable.routeEpoch !== backend.activeEpoch
    ) {
      throw new Error("Background command adoption lost its exact retained-process identity");
    }
    await adoptManagedSessionBackgroundCommand(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      turnId: fence.turnId,
      executionGeneration: fence.executionGeneration,
      attemptId: fence.attemptId,
      processId: process.id,
      expected: retainedProcessSettlementIdentity(durable),
      command: command ?? "Background command",
      ...(processGroupMarker ? { processGroupMarker } : {}),
    });
  };
}

/** A later turn reaches a background command an earlier turn of this session
 * started by the handle the model was given. The lookup is only a locator: the
 * routing session binds the result to its exact home backend or refuses it. */
function findSessionProcessForTurn(
  services: RoutingWiringServices,
  ids: RoutingWiringIds,
  sdkBackendId: string,
  home?: { leaseEpoch: number; instanceId: string },
): ((providerSessionId: number) => Promise<RoutingRetainedProcessAdoption | null>) | undefined {
  const fence = ids.workspaceMutationFence;
  if (!fence) return undefined;
  const providerBackend = sandboxBackendForSdkBackendId(sdkBackendId) ?? sdkBackendId;
  return async (providerSessionId) => {
    const process = await findRunningSessionBackgroundProcess(services.db, {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      providerSessionId,
      providerBackend,
      ...(home ? { leaseEpoch: home.leaseEpoch, providerInstanceId: home.instanceId } : {}),
    });
    if (!process) return null;
    const providerCommand = await getRetainedProviderCommand(services.db, {
      accountId: fence.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      processId: process.id,
    });
    return {
      process: {
        id: process.id,
        providerSessionId: process.providerSessionId,
        ...(providerCommand ? { providerCommand } : {}),
      },
      backend: {
        sandboxId: null,
        leaseEpoch: process.leaseEpoch,
        providerInstanceId: process.providerInstanceId,
        activeEpoch: process.routeEpoch,
      },
    };
  };
}

/** Build the selfhosted `ControlRpc` over the events bus's request/reply
 *  connection. A null bus / unconfigured NATS yields a NatsControlRpc whose
 *  connection factory returns null → agent_offline on every op (never a throw). */
function controlRpcFactory(bus: EventBus | undefined): () => ControlRpc {
  return () =>
    new NatsControlRpc(async (): Promise<NatsRequestConnection | null> => {
      if (!bus) {
        return null;
      }
      return bus.getRequestConnection();
    });
}

/**
 * Wrap an established group-box session in a `RoutingSandboxSession` so a mid-turn
 * swap routes the NEXT tool call to the new active sandbox. Returns the SAME
 * established handle with its `session` replaced by the stable proxy; the
 * client/sessionState/instanceId/backendId are preserved (the lease still owns
 * the group box's lifecycle — the proxy is a routing veneer, not an owner).
 *
 * The DEFAULT pointer (active_sandbox_id == null) routes to the established group
 * session unchanged (backward-compat). A swap to a selfhosted machine routes to a
 * SelfhostedSession bound to the target's enrollment agentId, fenced under the
 * swap's active_epoch.
 */
export function wrapTurnBoxWithRouting(
  services: TurnRoutingWiringServices,
  ids: RoutingWiringIds,
  established: EstablishedSandboxSession,
): EstablishedSandboxSession {
  const { db, settings, bus, onOp } = services;
  const backgroundCommandAccountId = ids.workspaceMutationFence?.accountId;
  const backgroundCommandAttempt = ids.workspaceMutationFence;
  const beforeMutation = beforePersistableHomeMutation(services, ids, ids.homeLease);
  const afterMutation = afterPersistableHomeMutation(services, ids, ids.homeLease);
  const beforeProcessMutation = beforeRetainedProcessMutation(services, ids);
  const afterProcessMutation = afterRetainedProcessMutation(services, ids);
  const settleProcess = settleRetainedProcessForTurn(services, ids);
  const isProcessSettled = isRetainedProcessSettledForTurn(services, ids);
  const adoptProcessAsBackgroundCommand = adoptRetainedProcessAsBackgroundCommandForTurn(
    services,
    ids,
  );
  const findSessionProcess = ids.homeLease
    ? findSessionProcessForTurn(services, ids, established.backendId, ids.homeLease)
    : undefined;
  const resolver = makeActiveBackendResolver({
    workspaceId: ids.workspaceId,
    defaultBackend: established.session as RoutableBackendSession,
    defaultKind: established.backendId,
    getSandbox: async (sandboxId): Promise<RoutableSandbox | null> => {
      const sandbox = ids.personalMachineAttempt
        ? await getSandboxForAttempt(
            db,
            {
              ...ids.personalMachineAttempt,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
            },
            sandboxId,
          )
        : await getSandbox(
            db,
            ids.resourceAccountId && ids.resourceSubjectId
              ? {
                  accountId: ids.resourceAccountId,
                  workspaceId: ids.workspaceId,
                  subjectId: ids.resourceSubjectId,
                }
              : ids.workspaceId,
            sandboxId,
          );
      return sandbox
        ? {
            id: sandbox.id,
            workspaceId: sandbox.workspaceId,
            kind: sandbox.kind,
            name: sandbox.name,
            ...(sandbox.scope ? { scope: sandbox.scope } : {}),
            enrollmentId: sandbox.enrollmentId,
          }
        : null;
    },
    controlRpcFactory: controlRpcFactory(bus),
    resolveSelfhostedConnection: async (sandbox) => {
      if (!sandbox.enrollmentId) return null;
      const enrollment = await resolveRoutedMachineConnection(services, ids, sandbox);
      return connectionBindingFor(services, enrollment);
    },
    relay: relayConfigFromSettings(settings),
    // A selfhosted swap target runs real commands too, so give it the same split
    // deadlines the machine-primary establish path uses (short control, long exec).
    ...selfhostedResolverTimeouts(settings),
    ...(onOp !== undefined ? { selfhostedOnOp: onOp } : {}),
    // A workspace file transfer job on a swap or pin target: internal
    // custody, never a visible command, and no turn fence.
    ...(backgroundCommandAccountId
      ? {
          selfhostedRetainInternalJob: directRequestInternalJobCustody(db, {
            accountId: backgroundCommandAccountId,
            workspaceId: ids.workspaceId,
            sessionId: ids.sessionId,
          }),
        }
      : {}),
    ...(backgroundCommandAccountId && backgroundCommandAttempt
      ? {
          selfhostedAdoptBackgroundCommand: async (command) => {
            const adopted = await adoptConnectedMachineSessionBackgroundCommand(db, {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              turnId: backgroundCommandAttempt.turnId,
              executionGeneration: backgroundCommandAttempt.executionGeneration,
              attemptId: backgroundCommandAttempt.attemptId,
              commandId: crypto.randomUUID(),
              controlWorkspaceId: command.controlWorkspaceId,
              enrollmentId: command.enrollmentId,
              connectionInstanceId: command.connectionInstanceId,
              opId: command.opId,
              command: command.command,
              ...(command.abandoned ? { abandoned: true } : {}),
            });
            return { commandId: adopted.id };
          },
          selfhostedSettleBackgroundCommand: async (command) => {
            const settlement = await settleConnectedMachineSessionBackgroundCommand(db, {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              commandId: command.commandId,
              controlWorkspaceId: command.controlWorkspaceId,
              enrollmentId: command.enrollmentId,
              connectionInstanceId: command.connectionInstanceId,
              opId: command.opId,
              outcome: command.outcome,
              exitCode: command.exitCode,
              reason: command.reason,
              backgroundChildrenStopped: command.backgroundChildrenStopped,
              ...(command.failure ? { failure: command.failure } : {}),
            });
            if (settlement && bus) {
              await bus
                .publish(ids.workspaceId, ids.sessionId, settlement.events)
                .catch(() => undefined);
            }
            if (settlement) {
              await signalBackgroundCommandWakes(
                settlement.wakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
          },
          selfhostedCaptureBackgroundCommandOutput: captureConnectedCommandOutput(
            db,
            {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
            },
            bus,
          ),
        }
      : {}),
    // The turn's declared environment → a selfhosted swap target's manifest, so the
    // agent's manifest describes the routed machine. Mirrors the group
    // box, which is created WITH this same environment (resumeBoxForTurn).
    ...(ids.environment !== undefined ? { environment: ids.environment } : {}),
    ...(ids.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: ids.transientExecEnvironment }
      : {}),
    // Stage D machine-primary: pin THIS established SelfhostedSession for the machine
    // pointer so the resolver returns the SAME instance (no two-instance manifest
    // divergence). `established.session` is the SelfhostedSession the establish branch
    // bound to (sandboxId, epoch).
    ...(ids.pinnedSelfhosted
      ? {
          pinnedSelfhosted: {
            sandboxId: ids.pinnedSelfhosted.sandboxId,
            epoch: ids.pinnedSelfhosted.epoch,
            session: established.session as RoutableBackendSession,
          },
        }
      : {}),
    // A modal swap target in the turn path would need its own lease resume-by-id;
    // that is a future cross-group-box concern. Until then a modal swap target is
    // unresolvable (the swap tool validates liveness, so this only triggers if a
    // session points at a sibling modal box the turn cannot resume here) and the
    // op surfaces unresolvable — never a silent wrong-box landing.
    //
    // A pinned machine is never this turn's home. A null pointer means the chat's
    // own managed box, for machine-home chats too: turn start never resolves null to
    // a machine. So a mid-turn move home must not keep dispatching to the pinned
    // machine (whose per-operation authority now refuses it, because the machine is
    // no longer the active sandbox). The null branch throws the typed
    // `home_unavailable_this_turn` transition, and failure settlement continues the
    // same logical turn on the home box in a fresh attempt.
    ...(ids.pinnedSelfhosted ? { defaultIsHome: false } : {}),
    ...(ids.homeLease
      ? {
          resolveDefaultBackend: () =>
            resolveCurrentHomeBackend(
              services,
              {
                workspaceId: ids.workspaceId,
                sessionId: ids.sessionId,
                accountId: ids.homeLease!.accountId,
                sandboxGroupId: ids.homeLease!.sandboxGroupId,
                backend: ids.homeLease!.backend,
              },
              established,
            ),
        }
      : {}),
  });

  const proxy = new RoutingSandboxSession({
    // Seed the DEFAULT backend (the established group box) at construction so
    // `session.state` is the real backend's state object BEFORE the first op. The
    // SDK reads `session.state.manifest` at turn START (and writes it back); an
    // empty `{}` there crashes serializeManifestEnvironment /
    // validateProvidedSessionManifestUpdate. This is byte-identical to what the
    // resolver returns for the default pointer (`activeSandboxId === null`).
    defaultResolved: {
      session: established.session as RoutableBackendSession,
      sandboxId: null,
      kind: established.backendId,
      ...(ids.homeLease
        ? {
            leaseEpoch: ids.homeLease.leaseEpoch,
            providerInstanceId: ids.homeLease.instanceId,
          }
        : {}),
    },
    readPointer: async () => {
      if (!routingEnabled(settings)) {
        return { activeSandboxId: null, activeEpoch: 0 };
      }
      const pointer = await readActiveSandbox(db, ids.workspaceId, ids.sessionId);
      return pointer ?? { activeSandboxId: null, activeEpoch: 0 };
    },
    resolveActiveBackend: resolver,
    ...(services.onSandboxOperation ? { onOperation: services.onSandboxOperation } : {}),
    ...(services.onSandboxCaptureWait ? { onCaptureWait: services.onSandboxCaptureWait } : {}),
    ...routedOperationPhaseObserver(services),
    providerCommandHandle: admittedCommandHandle,
    providerSupervisionReady: async () =>
      settings.modalCommandSupervisionEnabled && (await supervisedCommandProtocolReady(db)),
    ...(ids.workspaceMutationFence
      ? {
          providerCommandPersistence: (process: RoutingRetainedProcess) =>
            retainedProviderCommandPersistence(
              db,
              {
                accountId: ids.workspaceMutationFence!.accountId,
                workspaceId: ids.workspaceId,
                sessionId: ids.sessionId,
                processId: process.id,
              },
              services.bus
                ? (events) => services.bus!.publish(ids.workspaceId, ids.sessionId, events)
                : undefined,
            ),
        }
      : {}),
    ...(beforeMutation ? { beforeMutation } : {}),
    ...(afterMutation ? { afterMutation } : {}),
    ...(beforeProcessMutation ? { beforeProcessMutation } : {}),
    ...(afterProcessMutation ? { afterProcessMutation } : {}),
    ...(settleProcess ? { settleProcess } : {}),
    ...(isProcessSettled ? { isProcessSettled } : {}),
    ...(ids.workspaceMutationFence
      ? { observeProcessTerminal: observeRetainedProcessTerminalForTurn(services, ids)! }
      : {}),
    ...(ids.workspaceMutationFence
      ? { captureProcessOutput: captureRetainedProcessOutputForTurn(services, ids)! }
      : {}),
    ...(adoptProcessAsBackgroundCommand ? { adoptProcessAsBackgroundCommand } : {}),
    ...(findSessionProcess ? { findSessionProcess } : {}),
    ...(ids.homeLease
      ? {
          onDefaultBackendError: async ({
            error,
            backend,
          }: {
            error: unknown;
            backend: ResolvedActiveBackend;
          }) => {
            const home = ids.homeLease!;
            if (!isProviderSandboxGoneDuringRoutedOperation(home.backend, error)) return null;
            const expectedEpoch = backend.leaseEpoch ?? home.leaseEpoch;
            const expectedInstanceId = backend.providerInstanceId ?? home.instanceId;
            const marked = await markWarmLeaseInstanceLost(db, {
              accountId: home.accountId,
              workspaceId: ids.workspaceId,
              sandboxGroupId: home.sandboxGroupId,
              expectedEpoch,
              expectedInstanceId,
              expectedBackend: home.backend,
              diagnostic: "provider_not_found_during_routed_operation",
              providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
                settings,
                home.backend as Settings["sandboxBackend"],
              ),
            });
            if (marked.status === "marked") {
              await publishDurableSessionEvents(
                services.bus,
                ids.workspaceId,
                marked.backgroundCommandEvents,
              );
              await services.onHomeSandboxLost?.({
                sandboxGroupId: home.sandboxGroupId,
                instanceId: expectedInstanceId,
                leaseEpoch: marked.lease.leaseEpoch,
              });
              await signalBackgroundCommandWakes(
                marked.backgroundCommandWakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
            const lease = marked.lease;
            const restore = lease?.recovery.restore.status;
            return {
              leaseEpoch: lease?.leaseEpoch ?? expectedEpoch,
              recovery:
                marked.status === "stale"
                  ? ("superseded" as const)
                  : restore === "pending"
                    ? ("pending" as const)
                    : restore === "degraded"
                      ? ("degraded" as const)
                      : ("unrecoverable" as const),
            };
          },
        }
      : {}),
  });

  return { ...established, session: proxy };
}

export function wrapLazyTurnBoxWithRouting(
  services: TurnRoutingWiringServices,
  ids: RoutingWiringIds,
  args: {
    client: EstablishedSandboxSession["client"];
    backendId: string;
    agentDefaultManifest: unknown;
    provisioner: {
      get(): Promise<{
        established: EstablishedSandboxSession;
        leaseEpoch?: number;
      }>;
    };
    homeLeaseIdentity?: {
      accountId: string;
      sandboxGroupId: string;
      backend: string;
    };
    onFirstOperation?: RoutingSandboxFirstOperationObserver;
  },
): EstablishedSandboxSession {
  const { db, settings, bus, onOp } = services;
  const backgroundCommandAccountId = ids.workspaceMutationFence?.accountId;
  const backgroundCommandAttempt = ids.workspaceMutationFence;
  const beforeMutation = beforePersistableHomeMutation(services, ids, args.homeLeaseIdentity);
  const afterMutation = afterPersistableHomeMutation(services, ids, args.homeLeaseIdentity);
  const beforeProcessMutation = beforeRetainedProcessMutation(services, ids);
  const afterProcessMutation = afterRetainedProcessMutation(services, ids);
  const settleProcess = settleRetainedProcessForTurn(services, ids);
  const isProcessSettled = isRetainedProcessSettledForTurn(services, ids);
  const adoptProcessAsBackgroundCommand = adoptRetainedProcessAsBackgroundCommandForTurn(
    services,
    ids,
  );
  const defaultBackend = sandboxBackendForSdkBackendId(args.backendId);
  // The lazily provisioned home's epoch and instance are known only after
  // provisioning; the routing session binds the lookup to that exact backend.
  const findSessionProcess = args.homeLeaseIdentity
    ? findSessionProcessForTurn(services, ids, args.backendId)
    : undefined;
  const defaultSupportsPty = defaultBackend
    ? PROVIDER_REGISTRY[defaultBackend].sessionSupportsPty
    : false;
  const syntheticSession: RoutableBackendSession = {
    state: { manifest: args.agentDefaultManifest },
    // The SDK binds shell tools synchronously before lazy provisioning, so this
    // answer decides whether the turn offers write_stdin. It is the provider's
    // own live-session answer: a turn whose box was resolved before binding (an
    // attached file, a resumed box) must offer exactly the same tools as one
    // that binds first, or the tool list flips and the prompt cache misses. The
    // async cancellation transport below still resolves the exact live route
    // before executing a command.
    supportsPty: () => defaultSupportsPty,
  };
  const routedResolver = makeActiveBackendResolver({
    workspaceId: ids.workspaceId,
    defaultBackend: syntheticSession,
    defaultKind: UNPROVISIONED_BACKEND_KIND,
    getSandbox: async (sandboxId): Promise<RoutableSandbox | null> => {
      const sandbox = ids.personalMachineAttempt
        ? await getSandboxForAttempt(
            db,
            {
              ...ids.personalMachineAttempt,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
            },
            sandboxId,
          )
        : await getSandbox(
            db,
            ids.resourceAccountId && ids.resourceSubjectId
              ? {
                  accountId: ids.resourceAccountId,
                  workspaceId: ids.workspaceId,
                  subjectId: ids.resourceSubjectId,
                }
              : ids.workspaceId,
            sandboxId,
          );
      return sandbox
        ? {
            id: sandbox.id,
            workspaceId: sandbox.workspaceId,
            kind: sandbox.kind,
            name: sandbox.name,
            ...(sandbox.scope ? { scope: sandbox.scope } : {}),
            enrollmentId: sandbox.enrollmentId,
          }
        : null;
    },
    controlRpcFactory: controlRpcFactory(bus),
    resolveSelfhostedConnection: async (sandbox) => {
      if (!sandbox.enrollmentId) return null;
      const enrollment = await resolveRoutedMachineConnection(services, ids, sandbox);
      return connectionBindingFor(services, enrollment);
    },
    relay: relayConfigFromSettings(settings),
    ...selfhostedResolverTimeouts(settings),
    ...(onOp !== undefined ? { selfhostedOnOp: onOp } : {}),
    // A workspace file transfer job on a swap or pin target: internal
    // custody, never a visible command, and no turn fence.
    ...(backgroundCommandAccountId
      ? {
          selfhostedRetainInternalJob: directRequestInternalJobCustody(db, {
            accountId: backgroundCommandAccountId,
            workspaceId: ids.workspaceId,
            sessionId: ids.sessionId,
          }),
        }
      : {}),
    ...(backgroundCommandAccountId && backgroundCommandAttempt
      ? {
          selfhostedAdoptBackgroundCommand: async (command) => {
            const adopted = await adoptConnectedMachineSessionBackgroundCommand(db, {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              turnId: backgroundCommandAttempt.turnId,
              executionGeneration: backgroundCommandAttempt.executionGeneration,
              attemptId: backgroundCommandAttempt.attemptId,
              commandId: crypto.randomUUID(),
              controlWorkspaceId: command.controlWorkspaceId,
              enrollmentId: command.enrollmentId,
              connectionInstanceId: command.connectionInstanceId,
              opId: command.opId,
              command: command.command,
              ...(command.abandoned ? { abandoned: true } : {}),
            });
            return { commandId: adopted.id };
          },
          selfhostedSettleBackgroundCommand: async (command) => {
            const settlement = await settleConnectedMachineSessionBackgroundCommand(db, {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              commandId: command.commandId,
              controlWorkspaceId: command.controlWorkspaceId,
              enrollmentId: command.enrollmentId,
              connectionInstanceId: command.connectionInstanceId,
              opId: command.opId,
              outcome: command.outcome,
              exitCode: command.exitCode,
              reason: command.reason,
              backgroundChildrenStopped: command.backgroundChildrenStopped,
              ...(command.failure ? { failure: command.failure } : {}),
            });
            if (settlement && bus) {
              await bus
                .publish(ids.workspaceId, ids.sessionId, settlement.events)
                .catch(() => undefined);
            }
            if (settlement) {
              await signalBackgroundCommandWakes(
                settlement.wakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
          },
          selfhostedCaptureBackgroundCommandOutput: captureConnectedCommandOutput(
            db,
            {
              accountId: backgroundCommandAccountId,
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
            },
            bus,
          ),
        }
      : {}),
    ...(ids.environment !== undefined ? { environment: ids.environment } : {}),
    ...(ids.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: ids.transientExecEnvironment }
      : {}),
  });

  const proxy = new RoutingSandboxSession({
    // Before the first op the SDK reads `state.manifest`; the synthetic backend
    // points at agent.defaultManifest BY REFERENCE so the provided-session delta is
    // empty. The first default-pointer op resolves the real box through the
    // provisioner and `state` switches to that real backend by reference.
    defaultResolved: {
      session: syntheticSession,
      sandboxId: null,
      kind: UNPROVISIONED_BACKEND_KIND,
    },
    readPointer: async () => {
      const pointer = await readActiveSandbox(db, ids.workspaceId, ids.sessionId);
      return pointer ?? { activeSandboxId: null, activeEpoch: 0 };
    },
    resolveActiveBackend: async (pointer) => {
      if (pointer.activeSandboxId === null || !routingEnabled(settings)) {
        const provisioned = await args.provisioner.get();
        if (args.homeLeaseIdentity && provisioned.leaseEpoch !== undefined) {
          return resolveCurrentHomeBackend(
            services,
            {
              workspaceId: ids.workspaceId,
              sessionId: ids.sessionId,
              accountId: args.homeLeaseIdentity.accountId,
              sandboxGroupId: args.homeLeaseIdentity.sandboxGroupId,
              backend: args.homeLeaseIdentity.backend,
            },
            provisioned.established,
          );
        }
        return {
          session: provisioned.established.session as RoutableBackendSession,
          sandboxId: null,
          kind: provisioned.established.backendId,
        };
      }
      return routedResolver(pointer);
    },
    ...(services.onSandboxOperation ? { onOperation: services.onSandboxOperation } : {}),
    ...(services.onSandboxCaptureWait ? { onCaptureWait: services.onSandboxCaptureWait } : {}),
    ...routedOperationPhaseObserver(services),
    ...(args.onFirstOperation ? { onFirstOperation: args.onFirstOperation } : {}),
    providerCommandHandle: admittedCommandHandle,
    providerSupervisionReady: async () =>
      settings.modalCommandSupervisionEnabled && (await supervisedCommandProtocolReady(db)),
    ...(ids.workspaceMutationFence
      ? {
          providerCommandPersistence: (process: RoutingRetainedProcess) =>
            retainedProviderCommandPersistence(
              db,
              {
                accountId: ids.workspaceMutationFence!.accountId,
                workspaceId: ids.workspaceId,
                sessionId: ids.sessionId,
                processId: process.id,
              },
              services.bus
                ? (events) => services.bus!.publish(ids.workspaceId, ids.sessionId, events)
                : undefined,
            ),
        }
      : {}),
    ...(beforeMutation ? { beforeMutation } : {}),
    ...(afterMutation ? { afterMutation } : {}),
    ...(beforeProcessMutation ? { beforeProcessMutation } : {}),
    ...(afterProcessMutation ? { afterProcessMutation } : {}),
    ...(settleProcess ? { settleProcess } : {}),
    ...(isProcessSettled ? { isProcessSettled } : {}),
    ...(ids.workspaceMutationFence
      ? { observeProcessTerminal: observeRetainedProcessTerminalForTurn(services, ids)! }
      : {}),
    ...(ids.workspaceMutationFence
      ? { captureProcessOutput: captureRetainedProcessOutputForTurn(services, ids)! }
      : {}),
    ...(adoptProcessAsBackgroundCommand ? { adoptProcessAsBackgroundCommand } : {}),
    ...(findSessionProcess ? { findSessionProcess } : {}),
    ...(args.homeLeaseIdentity
      ? {
          onDefaultBackendError: async ({
            error,
            backend,
          }: {
            error: unknown;
            backend: ResolvedActiveBackend;
          }) => {
            const home = args.homeLeaseIdentity!;
            if (!isProviderSandboxGoneDuringRoutedOperation(home.backend, error)) return null;
            if (backend.leaseEpoch === undefined || backend.providerInstanceId === undefined) {
              return null;
            }
            const marked = await markWarmLeaseInstanceLost(db, {
              accountId: home.accountId,
              workspaceId: ids.workspaceId,
              sandboxGroupId: home.sandboxGroupId,
              expectedEpoch: backend.leaseEpoch,
              expectedInstanceId: backend.providerInstanceId,
              expectedBackend: home.backend,
              diagnostic: "provider_not_found_during_routed_operation",
              providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
                settings,
                home.backend as Settings["sandboxBackend"],
              ),
            });
            if (marked.status === "marked") {
              await publishDurableSessionEvents(
                services.bus,
                ids.workspaceId,
                marked.backgroundCommandEvents,
              );
              await services.onHomeSandboxLost?.({
                sandboxGroupId: home.sandboxGroupId,
                instanceId: backend.providerInstanceId,
                leaseEpoch: marked.lease.leaseEpoch,
              });
              await signalBackgroundCommandWakes(
                marked.backgroundCommandWakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
            const lease = marked.lease;
            const restore = lease?.recovery.restore.status;
            return {
              leaseEpoch: lease?.leaseEpoch ?? backend.leaseEpoch,
              recovery:
                marked.status === "stale"
                  ? ("superseded" as const)
                  : restore === "pending"
                    ? ("pending" as const)
                    : restore === "degraded"
                      ? ("degraded" as const)
                      : ("unrecoverable" as const),
            };
          },
        }
      : {}),
  });

  return {
    client: args.client,
    session: proxy,
    sessionState: undefined,
    instanceId: "unprovisioned",
    backendId: args.backendId,
  };
}

export type SelfhostedTurnSessionArgs = {
  accountId: string;
  /** Authorization/session workspace. */
  workspaceId: string;
  sessionId: string;
  /** Physical machine-origin workspace used in control-plane routing. */
  controlWorkspaceId?: string;
  /** Exact launching attempt required before a live Connected Machine command
   * can transfer into session ownership. Omitted by non-turn/test callers,
   * which therefore cannot yield a durable background command. */
  backgroundCommandAttempt?: Pick<
    NonNullable<RoutingWiringIds["workspaceMutationFence"]>,
    "turnId" | "executionGeneration" | "attemptId"
  >;
  /** The target machine's enrollment id == the agent subject id. */
  agentId: string;
  /** Exact daemon process currently leased for the enrollment. */
  connectionInstanceId: string;
  /** Whether the target machine advertised Capabilities.op_stream in its latest
   *  Hello. The runtime-side transport gate must still require the server flag. */
  opStream: boolean;
  /** Desired per-enrollment command policy and capability from the same live
   * enrollment snapshot as the process identity. */
  operationResourcePolicy: EnrollmentRecord["operationPolicy"];
  operationResourcePolicySupported: boolean;
  operationCpuQuotaSupported: boolean;
  /** Feature advertisement only; refreshed by exact live admission for each operation. */
  transactionalFsWriteSupported?: boolean;
  transactionalFsWriteMachineSupported?: boolean;
  browserControlHttpSupported?: boolean;
  runAsSupported?: boolean;
  githubGatewayProxySupported?: boolean;
  /** The active pointer's epoch — the control-op fence echoed to the agent. */
  epoch: number;
  /** The run's declared sandbox environment (the SAME object fed to buildAgent +
   *  the manifest), threaded so the agent's manifest describes this machine. */
  environment: Record<string, string>;
  /** Attempt-local values projected only onto this machine's child execs. */
  transientExecEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  /** The session working directory (per-session pointer). Null ⇒ workspace_root. */
  workingDir: string | null;
  /** Effective absolute host-native root frozen for this attempt. */
  workspaceRoot: string;
  /** Present whenever the turn has an initiating human. A machine can become
   * Only me during the turn, so every provider operation reads the current
   * scope and rechecks this frozen accepted-attempt authority immediately
   * before dispatch while the machine is user-owned. */
  personalMachineAttempt?: NonNullable<RoutingWiringIds["personalMachineAttempt"]> & {
    sessionId: string;
  };
};

/**
 * Stage D machine-primary establish: bind the live SelfhostedSession for a turn
 * whose ACTIVE sandbox is a connected machine — WITHOUT establishing or leasing a
 * phantom Modal home box. Reuses the SAME relay + ControlRpc wiring `wrapTurnBoxWithRouting`
 * builds (so the turn session and a later swap target dial the machine identically),
 * and the SAME `buildSelfhostedBackendSession` factory the routing resolver uses
 * (one build shape). Returns an `EstablishedSandboxSession` whose:
 *   - `client` is the SelfhostedSandboxClient (the OWNED-sandbox client the turn
 *     injects; its `serializeSessionState` round-trips `{agentId}`);
 *   - `session` is the live SelfhostedSession (the routing default + pin instance);
 *   - `backendId` is "selfhosted" (drives recording's desktopCapableBackend gate +
 *     the warm-rate keying) and `instanceId` is the enrollment/agent id.
 * No NATS round-trip happens here — `resume()` just re-addresses the subject — so a
 * headless/offline machine binds fine; its ops surface agent_offline lazily.
 */
/**
 * The op-stream injection for a machine-primary turn: present iff the machine
 * advertised `Capabilities.op_stream` in its latest Hello AND the server flag
 * is on AND a bus exists to carry frames. The transport rides the SAME managed
 * NATS connection as the control rpc (the bus's op-stream accessor). A bus
 * without the accessor yields no stream; an unbounded exec then fails before
 * starting instead of silently degrading to request/reply. Swap targets resolve
 * the same enrollment capability through the injected backend-resolver seam.
 */
function opStreamDepsFor(
  services: RoutingWiringServices,
  machineAdvertisesOpStream: boolean,
  outputReleaseSupported = false,
  connectionGeneration?: number,
): SelfhostedOpStreamDeps | undefined {
  const { bus, opJournal } = services;
  if (!machineAdvertisesOpStream || !bus) {
    return undefined;
  }
  return {
    transport: new NatsOpStreamTransport(async () => bus.getOpStreamConnection?.() ?? null),
    ...(opJournal !== undefined ? { journal: opJournal } : {}),
    ...(outputReleaseSupported ? { outputReleaseSupported: true } : {}),
    ...(connectionGeneration !== undefined
      ? { connectionGeneration: String(connectionGeneration) }
      : {}),
  };
}

/** Project one enrollment read into one exact runtime route. Capability and
 * process identity must be taken from the same snapshot. */
export function connectionBindingFor(
  services: RoutingWiringServices,
  enrollment: EnrollmentRecord | null,
): SelfhostedConnectionBinding | null {
  if (!enrollment?.connectionInstanceId) return null;
  const opStream = opStreamDepsFor(
    services,
    enrollment.opStream === true,
    enrollment.agentCapabilities.opRelease === true,
    enrollment.connectionGeneration,
  );
  return {
    workspaceId: enrollment.workspaceId,
    connectionInstanceId: enrollment.connectionInstanceId,
    workspaceRoot: enrollment.workspaceRoot,
    ...(opStream !== undefined ? { opStream } : {}),
    operationResourcePolicy: enrollment.operationPolicy,
    operationResourcePolicySupported: enrollment.agentCapabilities.operationResourcePolicy === true,
    operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
    transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
    transactionalFsWriteMachineSupported:
      enrollment.agentCapabilities.transactionalFsWriteMachine === true,
    browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
    runAsSupported: enrollment.agentCapabilities.runAs === true,
    githubGatewayProxySupported: enrollment.agentCapabilities.githubGatewayProxy === true,
  };
}

/** One line an operator can read when a Connected Machine authority check is
 * refused: the SQLSTATE, the fixed reason the database raised, and the
 * database functions that raised it. Never parameters or SQL text. */
export function machineAuthorityFailureLog(error: unknown): string {
  const sqlState = nestedPostgresSqlState(error);
  const reason = nestedPostgresMessage(error);
  const functions = safeDatabaseErrorFacts(error).plpgsql?.join(",");
  return (
    `Connected Machine authority check failed: sqlState=${sqlState ?? "none"}` +
    (reason ? ` reason=${reason}` : "") +
    (functions ? ` functions=${functions}` : "") +
    (sqlState ? "" : ` error=${error instanceof Error ? error.name : typeof error}`)
  );
}

/** The model only sees a failed authority check as tool text, which names the
 * query but not why PostgreSQL refused it. Log the refusal before rethrowing the
 * same error unchanged; its driver error stays attached as `cause`. */
async function resolvePersonalMachineConnectionWithDiagnostics(
  services: Pick<RoutingWiringServices, "db" | "observability">,
  input: Parameters<typeof resolvePersonalMachineConnectionForAttempt>[1],
): Promise<EnrollmentRecord | null> {
  try {
    return await resolvePersonalMachineConnectionForAttempt(services.db, input);
  } catch (error) {
    try {
      services.observability?.warn(machineAuthorityFailureLog(error), {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        attemptId: input.attemptId,
        enrollmentId: input.enrollmentId,
      });
    } catch {
      // Logging must not replace the refusal the caller is about to see.
    }
    throw error;
  }
}

/** Personal-machine discovery is not execution authority. A machine's audience
 * can change in place while a routed session is cached, so the current scope is
 * read from the enrollment itself, never from the sandbox snapshot taken when
 * the session was built. A machine that is Only me now rechecks the frozen
 * initiating human, exact current attempt, authorization snapshot and current
 * visibility-keyed grant immediately before each routed operation resolves a
 * live control-plane connection. */
async function resolveRoutedMachineConnection(
  services: Pick<RoutingWiringServices, "db" | "observability">,
  ids: RoutingWiringIds,
  sandbox: RoutableSandbox,
): Promise<EnrollmentRecord | null> {
  const { db } = services;
  if (!sandbox.enrollmentId) return null;
  const current = await getLiveEnrollmentConnection(db, sandbox.workspaceId, sandbox.enrollmentId);
  if (!current) return null;
  if (current.scope === "user") {
    const authority = ids.personalMachineAttempt;
    if (!authority) return null;
    return await resolvePersonalMachineConnectionWithDiagnostics(services, {
      accountId: authority.accountId,
      workspaceId: ids.workspaceId,
      subjectId: authority.subjectId,
      sessionId: ids.sessionId,
      turnId: authority.turnId,
      attemptId: authority.attemptId,
      executionGeneration: authority.executionGeneration,
      enrollmentId: sandbox.enrollmentId,
      requireActiveSandbox: true,
    });
  }
  if (!ids.resourceAccountId || !ids.resourceSubjectId) return current;
  return await getLiveEnrollmentConnection(
    db,
    {
      accountId: ids.resourceAccountId,
      workspaceId: ids.workspaceId,
      subjectId: ids.resourceSubjectId,
    },
    sandbox.enrollmentId,
  );
}

export async function establishSelfhostedTurnSession(
  services: RoutingWiringServices,
  args: SelfhostedTurnSessionArgs,
): Promise<EstablishedSandboxSession> {
  const { db, settings, bus, onOp } = services;
  const { timeoutMs, execTimeoutMs } = selfhostedTimeoutsFromSettings(settings);
  const opStream = opStreamDepsFor(services, args.opStream);
  const { client, session } = await buildSelfhostedBackendSession({
    workspaceId: args.workspaceId,
    ...(args.controlWorkspaceId !== undefined
      ? { controlWorkspaceId: args.controlWorkspaceId }
      : {}),
    agentId: args.agentId,
    connectionInstanceId: args.connectionInstanceId,
    workspaceRoot: args.workspaceRoot,
    relay: relayConfigFromSettings(settings),
    controlRpcFactory: controlRpcFactory(bus),
    epoch: args.epoch,
    environment: args.environment,
    ...(args.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: args.transientExecEnvironment }
      : {}),
    // Give this turn's exec ops the long deadline (control ops stay short) so a real
    // command is not killed at the control wall.
    timeoutMs,
    execTimeoutMs,
    operationResourcePolicy: args.operationResourcePolicy,
    operationResourcePolicySupported: args.operationResourcePolicySupported,
    operationCpuQuotaSupported: args.operationCpuQuotaSupported,
    transactionalFsWriteSupported: args.transactionalFsWriteSupported === true,
    transactionalFsWriteMachineSupported: args.transactionalFsWriteMachineSupported === true,
    browserControlHttpSupported: args.browserControlHttpSupported === true,
    runAsSupported: args.runAsSupported === true,
    githubGatewayProxySupported: args.githubGatewayProxySupported === true,
    resolveOperationAdmission: async () => {
      // The machine's audience can change in place during a turn. Read the
      // current scope on every admitted operation: a machine that is Only me now
      // needs the frozen accepted-attempt authority, a shared one does not.
      const current = await getLiveEnrollmentConnection(
        db,
        args.controlWorkspaceId ?? args.workspaceId,
        args.agentId,
      );
      const enrollment =
        current?.scope !== "user"
          ? current
          : args.personalMachineAttempt
            ? await resolvePersonalMachineConnectionWithDiagnostics(services, {
                accountId: args.personalMachineAttempt.accountId,
                workspaceId: args.workspaceId,
                subjectId: args.personalMachineAttempt.subjectId,
                sessionId: args.personalMachineAttempt.sessionId,
                turnId: args.personalMachineAttempt.turnId,
                attemptId: args.personalMachineAttempt.attemptId,
                executionGeneration: args.personalMachineAttempt.executionGeneration,
                enrollmentId: args.agentId,
                requireActiveSandbox: true,
              })
            : null;
      const binding = connectionBindingFor(services, enrollment);
      if (!binding) return null;
      if (!binding.workspaceRoot) {
        throw new ActiveBackendUnresolvableError(
          "workspace_root_unavailable",
          "Connected Machine no longer has a reported workspace root",
        );
      }
      return {
        ...binding,
        workspaceRoot: resolveConnectedMachineWorkspaceRoot(binding.workspaceRoot, args.workingDir),
      };
    },
    ...agentBackgroundCommandDeps(db, bus, {
      accountId: args.accountId,
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      wake: backgroundCommandWakeSender(services.wakeSessionWorkflow),
      ...(args.backgroundCommandAttempt
        ? { backgroundCommandAttempt: args.backgroundCommandAttempt }
        : {}),
    }),
    // Meter every control op (out-of-band telemetry) — no-op when unwired.
    ...(onOp !== undefined ? { onOp } : {}),
    // The streaming exec transport — present iff the machine advertised the
    // capability AND the server flag is on. Connected Machine exec fails closed
    // when it is absent; there is no request/reply downgrade.
    ...(opStream !== undefined ? { opStream } : {}),
  });
  return {
    client,
    session,
    sessionState: { agentId: args.agentId },
    instanceId: args.agentId,
    backendId: "selfhosted",
  };
}

/** Whether the routing proxy should wrap the turn box: the hot-swap feature is
 *  gated by the selfhosted flag (the active pointer + swap tools are only
 *  meaningful when selfhosted is enabled). With the flag off the established
 *  group box is injected unchanged — byte-for-byte today. */
export function routingEnabled(settings: Settings): boolean {
  return settings.sandboxSelfhostedEnabled === true;
}

/** Whether the turn should defer sandbox provisioning to the first dispatched op
 *  (the in-process single-flight provisioner behind the routing proxy's
 *  resolveActiveBackend). Lazy is a property of the OWNED path only — the SDK never
 *  creates/resumes an injected session, so we own establish timing — hence gated on
 *  BOTH flags. With either off the turn provisions eagerly at turn start, exactly as
 *  today. NB: under lazy the box is ALWAYS wrapped in the routing proxy (the proxy's
 *  resolver IS the establish seam), independent of `routingEnabled`. */
export function lazyProvisionEnabled(settings: Settings): boolean {
  return settings.sandboxLazyProvisionEnabled === true && settings.sandboxOwnershipEnabled === true;
}
