// apps/api/src/sandbox/channel-a.ts — wire the agent-loop-free routing proxy to the
// real DB pointer + the live NATS control plane for the API-DIRECT Channel-A path
// (M7). Symmetric with apps/worker/src/sandbox-routing.ts (the turn path).
//
// A Channel-A op runs against one established home: either a lease-owned provider
// box or a Connected Machine home that intentionally has no cloud lease. With
// hot-swap, the op must land on the session's CURRENTLY-active sandbox. The
// established session is wrapped in a `RoutingSandboxSession` that re-reads
// (active_sandbox_id, active_epoch) and dispatches to the active backend.
//
// The DB-coupled glue (readActiveSandbox / getSandbox / the selfhosted ControlRpc
// over the events bus) lives here, not in the leaf (which stays db-free).

import { sandboxLifecycleTransitionWaitMs, type Settings } from "@opengeni/config";
import { appendSessionCommandOutput } from "@opengeni/db/session-command-output";
import {
  createProviderCommandRetainer,
  supervisedCommandProtocolReady,
} from "@opengeni/db/retained-provider-commands";
import {
  advanceWorkspaceGenerationForDirectRequest,
  authorizePersonalMachineForAttempt,
  retainedProviderCommandPersistence,
  advanceWorkspaceGenerationForRetainedProcess,
  getLiveEnrollmentConnection,
  getRetainedProcess,
  getSandbox,
  getSandboxForAttempt,
  markWarmLeaseInstanceLost,
  nestedPostgresSqlState,
  readActiveSandbox,
  recordAbandonedDirectConnectedMachineCommand,
  resolvePersonalMachineConnectionForAttempt,
  retainWorkspaceMutationProcess,
  SandboxRetainedProcessPromotionFencedError,
  SandboxWorkspaceMutationOutputRejectedError,
  retainedProcessSettlementIdentity,
  settleRetainedProcess,
  signalBackgroundCommandWakes,
  verifyDirectWorkspaceMutationSettlement,
  verifyRetainedProcessMutationSettlement,
  type Database,
  type EnrollmentRecord,
  type SandboxRetainedProcess,
  type SandboxWorkspaceMutationAdmission,
} from "@opengeni/db";
import {
  appendAndPublishEvents,
  publishDurableEventsBySession,
  type EventBus,
} from "@opengeni/events";
import {
  backgroundCommandWakeSender,
  directRequestInternalJobCustody,
  type BackgroundCommandWakeSignal,
} from "./agent-background-commands";
import {
  ComputeSandboxSession,
  isProviderSandboxGoneDuringRoutedOperation,
  isInSandboxSupervisedProcess,
  makeActiveBackendResolver,
  NatsControlRpc,
  NatsOpStreamTransport,
  RoutingSandboxSession,
  RoutingMutationOutputRejectedError,
  resolveModalCheckpointProviderBindingForSession,
  type ControlRpc,
  type EstablishedSandboxSession,
  type NatsRequestConnection,
  type ResolvedActiveBackend,
  type RoutableBackendSession,
  type RoutableSandbox,
  type RoutingRetainedProcess,
  type RoutingRetainedProcessTerminalProof,
  type RoutingSandboxOperationObserver,
  type RoutingSandboxProviderCallAdmission,
  type RoutingSandboxMutationTracker,
  type RoutingSandboxCaptureWaitObserver,
  type SelfhostedRelayConfig,
  type SelfhostedConnectionBinding,
  type SelfhostedOpStreamDeps,
  type SelfhostedSessionDeps,
} from "@opengeni/runtime/sandbox";
import { waitingConnectionInstance } from "./waiting-connection";

type PersistableMutationAdmission = {
  admission: SandboxWorkspaceMutationAdmission;
  providerBinding: Awaited<
    ReturnType<typeof resolveModalCheckpointProviderBindingForSession>
  > | null;
};

const retainWorkspaceProviderCommand = createProviderCommandRetainer(
  retainWorkspaceMutationProcess,
  (error) => (error instanceof SandboxRetainedProcessPromotionFencedError ? error.process : null),
);

type DirectRetainedProcessRoute = {
  providerSessionId: number;
  providerBackend: string;
  providerInstanceId: string;
  leaseEpoch: number;
  routeKind: "home" | "active";
  routeTargetId: string | null;
  routeEpoch: number;
};

/** Why an internal API-direct process runs: an inline filesystem subprocess,
 * or a workspace file transfer job that outlives its request. */
export type DirectRetainedProcessPurpose = "synchronous_filesystem" | "workspace_transfer";

/** Internal processes (inline filesystem subprocesses and workspace file
 * transfer jobs) stay durably retained for cancellation, settlement and
 * recovery, but are not model-visible session background commands. */
export function directRetainedProcessBackgroundCommand(
  process: Pick<RoutingRetainedProcess, "id">,
  operation: string,
  purpose?: DirectRetainedProcessPurpose,
): { commandId: string; command: string } | undefined {
  return purpose ? undefined : { commandId: process.id, command: operation };
}

/** API-direct requests always use active-route authority. The default active
 * pointer is represented by a null target id; it is not a home-route write. */
export function directRetainedProcessMatchesBackend(
  durable: DirectRetainedProcessRoute,
  process: RoutingRetainedProcess,
  backend: ResolvedActiveBackend,
): boolean {
  return (
    durable.providerSessionId === process.providerSessionId &&
    durable.providerBackend === backend.kind &&
    durable.providerInstanceId === backend.providerInstanceId &&
    durable.leaseEpoch === backend.leaseEpoch &&
    durable.routeKind === "active" &&
    durable.routeTargetId === backend.sandboxId &&
    durable.routeEpoch === backend.activeEpoch
  );
}

export function retainedProcessBackgroundSettlement(
  process: Pick<SandboxRetainedProcess, "state" | "exitCode" | "settlementReason">,
  fallback: RoutingRetainedProcessTerminalProof,
): { outcome: "exited" | "lost"; exitCode: number | null; reason: string } {
  if (process.state === "active") {
    throw new Error("Retained-process settlement returned an active durable process");
  }
  return {
    outcome: process.state,
    exitCode: process.exitCode,
    reason: process.settlementReason ?? fallback.reason,
  };
}

export type ChannelARoutingServices = {
  db: Database;
  settings: Settings;
  bus?: EventBus;
  onSandboxOperation?: RoutingSandboxOperationObserver;
  /** Admit each physical provider call of this request (see
   * `RoutingSandboxSessionDeps.admitProviderCall`). */
  admitProviderCall?: RoutingSandboxProviderCallAdmission;
  /** Track each workspace-mutating dispatch of this request (see
   * `RoutingSandboxSessionDeps.trackWorkspaceMutation`). */
  trackWorkspaceMutation?: RoutingSandboxMutationTracker;
  onSandboxCaptureWait?: RoutingSandboxCaptureWaitObserver;
  waitSignal?: AbortSignal;
  /** Wakes a session waiting on a background command this routing settles.
   * Absent: the periodic wake dispatcher delivers the committed wake. */
  wakeSessionWorkflow?: BackgroundCommandWakeSignal | null | undefined;
};

/**
 * Whose access a Channel-A request uses to reach a Connected Machine. A person
 * uses their own. An agent acts for the person who started its turn, never as
 * itself, so it reaches the same machines that person can; a personal (Only me)
 * machine additionally needs that exact running attempt's per-chat permission,
 * rechecked before every routed operation like the worker's turn path.
 */
export type ChannelAMachineAuthority = {
  subjectId: string | null;
  /** Only browser.end/computer.end: preserve the owner's existing cleanup access. */
  ownerCleanup?: boolean;
  /** The request names its machine instead of following the chat's route, so an
   * agent needs its chat's permission for a personal machine but not to be
   * working there (as for run_on). */
  namedMachine?: boolean;
  personalMachineAttempt: {
    turnId: string;
    attemptId: string;
    executionGeneration: number;
  } | null;
};

/**
 * Resolve a Connected Machine's live runner for one Channel-A request. The
 * machine's audience can change in place, so its current scope is read from the
 * enrollment itself. An agent attempt reaches a personal machine only through
 * the same attempt admission as swap and run_on; everything else keeps the
 * caller-scoped lookup.
 */
export async function resolveChannelAMachineConnection(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    machineWorkspaceId: string;
    enrollmentId: string;
  },
  authority: ChannelAMachineAuthority,
): Promise<EnrollmentRecord | null> {
  const attempt = authority.personalMachineAttempt;
  const ownAccess = authority.subjectId
    ? {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: authority.subjectId,
      }
    : null;
  if (authority.ownerCleanup && ownAccess) {
    const owned = await getLiveEnrollmentConnection(db, ownAccess, input.enrollmentId);
    if (owned) return owned;
  }
  if (attempt) {
    const current = await getLiveEnrollmentConnection(
      db,
      input.machineWorkspaceId,
      input.enrollmentId,
    );
    if (!current || current.scope === "user") {
      const use = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: authority.subjectId,
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        executionGeneration: attempt.executionGeneration,
        enrollmentId: input.enrollmentId,
        requireActiveSandbox: !authority.ownerCleanup && !authority.namedMachine,
      };
      try {
        const admitted = await resolvePersonalMachineConnectionForAttempt(db, use);
        if (admitted || !current || !authority.namedMachine || !authority.subjectId) {
          return admitted;
        }
        // The attempt was not admitted to this machine when it started, because
        // its chat works elsewhere. Its chat's own permission still admits it.
        await authorizePersonalMachineForAttempt(db, { ...use, subjectId: authority.subjectId });
        return await resolvePersonalMachineConnectionForAttempt(db, use);
      } catch (error) {
        // The database raises these for "this chat may not use it", also when
        // the owner turned the machine off after the attempt was admitted.
        const sqlState = nestedPostgresSqlState(error);
        if (sqlState === "42501" || sqlState === "P0002") return null;
        throw error;
      }
    }
    if (!ownAccess) return current;
  }
  if (!ownAccess) return null;
  return await getLiveEnrollmentConnection(db, ownAccess, input.enrollmentId);
}

/** Agent requests see only the exact consented route, not the owner's fleet. */
export async function getChannelAMachineSandbox(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
  authority: ChannelAMachineAuthority,
  sandboxId: string,
) {
  if (authority.personalMachineAttempt) {
    return await getSandboxForAttempt(
      db,
      {
        ...input,
        ...authority.personalMachineAttempt,
        subjectId: authority.subjectId,
      },
      sandboxId,
    );
  }
  if (!authority.subjectId) return null;
  return await getSandbox(db, { ...input, subjectId: authority.subjectId }, sandboxId);
}

/** Map the deployment relay URL to the leaf's `SelfhostedRelayConfig` shape. The
 *  relay URL (`OPENGENI_SELFHOSTED_RELAY_URL`) may carry a path (the relay's wss
 *  route); a path-less URL defaults to the relay's `/stream` route (M8b). */
export function relayConfigFromSettings(settings: Settings): SelfhostedRelayConfig {
  const raw = settings.selfhostedRelayUrl?.trim();
  if (!raw) {
    return {
      host: "relay.opengeni.local",
      port: 443,
      tls: true,
      path: "/stream",
    };
  }
  try {
    const url = new URL(raw.includes("://") ? raw : `wss://${raw}`);
    const tls = url.protocol === "wss:" || url.protocol === "https:";
    const port = url.port ? Number(url.port) : tls ? 443 : 80;
    // Honor an explicit path in the configured URL; default the relay's /stream.
    const path = url.pathname && url.pathname !== "/" ? url.pathname : "/stream";
    return { host: url.hostname, port, tls, path };
  } catch {
    return { host: raw, port: 443, tls: true, path: "/stream" };
  }
}

/** The canonical relay dial-BASE URL (`scheme://host[:port]/stream`) handed to the
 *  agent PRODUCER. The agent's relay channel appends ONLY its routing query to
 *  this base (`channel.rs`: `format!("{relay_url}{sep}{query}")`) and relies on the
 *  base ALREADY carrying the relay's `/stream` route. `OPENGENI_SELFHOSTED_RELAY_URL`
 *  is frequently pathless (e.g. `wss://relay.<env>.app.opengeni.ai`), which made the
 *  producer dial a path-less URL the relay 400s. Derive the base from the SAME parser
 *  the CONSUMER uses (`relayConfigFromSettings`) so producer + consumer always agree
 *  on `/stream` — even when the configured URL omits it. An unconfigured relay maps to
 *  `""` (graceful degrade: the agent reports no-relay rather than dialing a synthetic
 * host). Fixes preview AND managed prod with no agent rebuild. */
export function relayDialBaseFromSettings(settings: Settings): string {
  if (!settings.selfhostedRelayUrl?.trim()) return "";
  const { host, port, tls, path } = relayConfigFromSettings(settings);
  const scheme = tls ? "wss" : "ws";
  const defaultPort = tls ? 443 : 80;
  const authority = port === defaultPort ? host : `${host}:${port}`;
  return `${scheme}://${authority}${path}`;
}

function controlRpcFactory(bus: EventBus | undefined): () => ControlRpc {
  return () =>
    new NatsControlRpc(async (): Promise<NatsRequestConnection | null> => {
      if (!bus) {
        return null;
      }
      return bus.getRequestConnection();
    });
}

async function resolveSelfhostedConnection(
  services: ChannelARoutingServices,
  ids: { accountId: string; workspaceId: string; sessionId: string },
  authority: ChannelAMachineAuthority,
  sandbox: RoutableSandbox,
): Promise<SelfhostedConnectionBinding | null> {
  if (!sandbox.enrollmentId) return null;
  const enrollment = await resolveChannelAMachineConnection(
    services.db,
    {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      machineWorkspaceId: sandbox.workspaceId,
      enrollmentId: sandbox.enrollmentId,
    },
    authority,
  );
  return channelAConnectionBinding(services, enrollment);
}

/** One live enrollment as the exact route a Channel-A request addresses. */
export function channelAConnectionBinding(
  services: Pick<ChannelARoutingServices, "settings" | "bus">,
  enrollment: EnrollmentRecord | null,
): SelfhostedConnectionBinding | null {
  if (!enrollment?.connectionInstanceId) return null;
  const opStream: SelfhostedOpStreamDeps | undefined =
    services.bus?.getOpStreamConnection && enrollment.opStream === true
      ? {
          transport: new NatsOpStreamTransport(
            async () => services.bus?.getOpStreamConnection?.() ?? null,
          ),
          ...(enrollment.agentCapabilities.opRelease === true
            ? { outputReleaseSupported: true }
            : {}),
          connectionGeneration: String(enrollment.connectionGeneration),
        }
      : undefined;
  return {
    // The machine is addressed in the workspace it is enrolled in. A personal
    // machine its owner allowed in another workspace keeps one connection,
    // subscribed under its own workspace, so the session's workspace would
    // address no one.
    workspaceId: enrollment.workspaceId,
    connectionInstanceId: enrollment.connectionInstanceId,
    workspaceRoot: enrollment.workspaceRoot,
    ...(opStream ? { opStream } : {}),
    operationResourcePolicy: enrollment.operationPolicy,
    operationResourcePolicySupported: enrollment.agentCapabilities.operationResourcePolicy === true,
    operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
    transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
    transactionalFsWriteMachineSupported:
      enrollment.agentCapabilities.transactionalFsWriteMachine === true,
    browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
  };
}

/** How a direct request (one outside any turn) hands over a command it
 * abandoned because its machine stopped answering or its agent restarted:
 * the session's command ledger records it with a stop request bound to the
 * exact connection and operation, and the reconciler decides its outcome. */
export function directRequestAbandonCommand(
  db: Database,
  ids: { accountId: string; workspaceId: string; sessionId: string },
): NonNullable<SelfhostedSessionDeps["abandonCommand"]> {
  return async (command) => {
    const recorded = await recordAbandonedDirectConnectedMachineCommand(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      commandId: crypto.randomUUID(),
      controlWorkspaceId: command.controlWorkspaceId,
      enrollmentId: command.enrollmentId,
      connectionInstanceId: command.connectionInstanceId,
      opId: command.opId,
      command: command.command,
    });
    return { commandId: recorded.id };
  };
}

/** Whether the routing proxy should wrap the Channel-A box: gated by the
 *  selfhosted flag (the active pointer + swap are only meaningful then). */
export function routingEnabled(settings: Settings): boolean {
  return settings.sandboxSelfhostedEnabled === true;
}

/**
 * Wrap an established home session in a `RoutingSandboxSession` so a Channel-A
 * op routes to the session's currently-active sandbox. Provider homes supply a
 * lease; machine homes supply a pinned selfhosted identity and no lease. Returns
 * the established handle with its `session` replaced by the stable proxy.
 */
export function wrapChannelABoxWithRouting(
  services: ChannelARoutingServices,
  ids: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    resourceSubjectId: string;
    /** Whose access reaches Connected Machines (see ChannelAMachineAuthority),
     * and who a workspace write on the cloud home is admitted for. Resolved
     * lazily, once, only when a request routes to a machine or writes to the
     * home. Omitted, the request uses `resourceSubjectId`'s own access. */
    machineAuthority?: () => Promise<ChannelAMachineAuthority>;
    homeLease?: {
      sandboxGroupId: string;
      leaseEpoch: number;
      instanceId: string;
      backend: string;
    };
    /** A machine-home Channel-A request has no cloud/home lease. Its already
     * established SelfhostedSession is pinned to the durable active pointer so
     * the first command uses the exact machine instance and epoch. */
    pinnedSelfhosted?: {
      sandboxId: string;
      epoch: number;
      /** The request named this machine: it stays there wherever the chat's
       * own route points. */
      named?: boolean;
    };
    directRequest: {
      requestId: string;
      holderId: string;
    };
  },
  established: EstablishedSandboxSession,
): EstablishedSandboxSession {
  const { db, settings, bus } = services;
  const homeLease = ids.homeLease;
  const abandonCommand = directRequestAbandonCommand(db, ids);
  const retainInternalJob = directRequestInternalJobCustody(db, ids);
  // A compute home runs the same agent protocol as a Connected Machine, so a
  // command it abandons enters the same ledger, and an internal job it runs
  // the same internal custody.
  const homeSession = (
    established.session instanceof ComputeSandboxSession
      ? established.session.bindTurn({ abandonCommand, retainInternalJob })
      : established.session
  ) as RoutableBackendSession;
  let machineAuthority: Promise<ChannelAMachineAuthority> | undefined;
  const resolveMachineAuthority = (): Promise<ChannelAMachineAuthority> => {
    machineAuthority ??= ids.machineAuthority
      ? ids.machineAuthority()
      : Promise.resolve({
          subjectId: ids.resourceSubjectId,
          personalMachineAttempt: null,
        });
    return machineAuthority;
  };
  // Who a workspace write on the cloud home is admitted for. The private-chat
  // owner check runs against it, so an agent's write is the person's who
  // started its turn, resolved the same way as its machine access; the
  // agent's own signing identity owns no chat. A turn no person started keeps
  // the request's own subject, which a private chat still refuses.
  const mutationInitiatorSubjectId = async (): Promise<string> =>
    (await resolveMachineAuthority()).subjectId ?? ids.resourceSubjectId;
  const beforeMutation = homeLease
    ? async ({
        op,
        backend,
      }: {
        op: string;
        backend: ResolvedActiveBackend;
      }): Promise<PersistableMutationAdmission | null> => {
        // Connected Machines and other non-persistable targets intentionally do
        // not dirty or advance the cloud-home archive generation.
        if (
          backend.sandboxId !== null ||
          backend.leaseEpoch === undefined ||
          backend.providerInstanceId === undefined
        ) {
          return null;
        }
        if (backend.activeEpoch === undefined) {
          throw new Error("API-direct workspace mutation resolved without an active route epoch");
        }
        const providerBinding =
          homeLease.backend === "modal"
            ? await resolveModalCheckpointProviderBindingForSession(settings, backend.session)
            : null;
        const admission = await advanceWorkspaceGenerationForDirectRequest(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          requestId: ids.directRequest.requestId,
          holderId: ids.directRequest.holderId,
          initiatorSubjectId: await mutationInitiatorSubjectId(),
          sandboxGroupId: homeLease.sandboxGroupId,
          expectedEpoch: backend.leaseEpoch,
          expectedInstanceId: backend.providerInstanceId,
          routeTargetId: backend.sandboxId,
          routeEpoch: backend.activeEpoch,
          operation: op,
          captureWaitMs: sandboxLifecycleTransitionWaitMs(settings),
          ...(services.waitSignal ? { waitSignal: services.waitSignal } : {}),
        });
        return { admission, providerBinding };
      }
    : undefined;
  const afterMutation = homeLease
    ? async ({
        op,
        backend,
        admission,
        outcome,
        retainedProcess,
        retainedProcessPurpose,
        transferPartialPath,
      }: {
        op: string;
        backend: ResolvedActiveBackend;
        admission: unknown;
        outcome: "resolved" | "rejected" | "outcome_unknown";
        result?: unknown;
        retainedProcess?: RoutingRetainedProcess;
        retainedProcessPurpose?: DirectRetainedProcessPurpose;
        transferPartialPath?: string;
      }): Promise<void> => {
        if (admission === null) return;
        if (
          !admission ||
          typeof admission !== "object" ||
          backend.leaseEpoch === undefined ||
          backend.providerInstanceId === undefined ||
          backend.activeEpoch === undefined
        ) {
          throw new Error("API-direct workspace mutation settlement lacked its exact admission");
        }
        const boundAdmission = admission as Partial<PersistableMutationAdmission>;
        const exactAdmission = boundAdmission.admission;
        if (
          !exactAdmission ||
          typeof exactAdmission.id !== "string" ||
          typeof exactAdmission.workspaceGeneration !== "number" ||
          !("providerBinding" in boundAdmission)
        ) {
          throw new Error("API-direct workspace mutation settlement lacked its bound admission");
        }
        if ((outcome === "resolved" || outcome === "outcome_unknown") && retainedProcess) {
          const backgroundCommand = directRetainedProcessBackgroundCommand(
            retainedProcess,
            op,
            retainedProcessPurpose,
          );
          await retainWorkspaceProviderCommand(db, {
            accountId: ids.accountId,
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
            ...(backgroundCommand ? { backgroundCommand } : {}),
            // The reconciler that settles a transfer job sweeps what it left
            // and, for an import, the partial file it writes in the workspace.
            ...(retainedProcessPurpose === "workspace_transfer"
              ? {
                  purpose: "workspace_transfer" as const,
                  ...(transferPartialPath ? { transferPartialPath } : {}),
                }
              : {}),
            owner: {
              kind: "direct",
              requestId: ids.directRequest.requestId,
              holderId: ids.directRequest.holderId,
              initiatorSubjectId: await mutationInitiatorSubjectId(),
              sandboxGroupId: homeLease.sandboxGroupId,
              expectedEpoch: backend.leaseEpoch,
              expectedInstanceId: backend.providerInstanceId,
              routeTargetId: exactAdmission.routeTargetId,
              routeEpoch: exactAdmission.routeEpoch,
            },
          });
          return;
        }
        if (outcome === "outcome_unknown")
          throw new Error(
            "Outcome-unknown command settlement requires its exact retained invocation",
          );
        try {
          await verifyDirectWorkspaceMutationSettlement(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sessionId: ids.sessionId,
            requestId: ids.directRequest.requestId,
            holderId: ids.directRequest.holderId,
            initiatorSubjectId: await mutationInitiatorSubjectId(),
            sandboxGroupId: homeLease.sandboxGroupId,
            expectedEpoch: backend.leaseEpoch,
            expectedInstanceId: backend.providerInstanceId,
            routeTargetId: exactAdmission.routeTargetId,
            routeEpoch: exactAdmission.routeEpoch,
            admission: exactAdmission,
            operation: op,
            outcome,
          });
        } catch (error) {
          if (
            error instanceof SandboxWorkspaceMutationOutputRejectedError &&
            error.matchesPhysicalSettlement({
              accountId: ids.accountId,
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
      }
    : undefined;
  const beforeProcessMutation = homeLease
    ? async ({
        op,
        process,
      }: {
        op: string;
        backend: ResolvedActiveBackend;
        process: RoutingRetainedProcess;
      }): Promise<SandboxWorkspaceMutationAdmission> =>
        await advanceWorkspaceGenerationForRetainedProcess(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          processId: process.id,
          operation: op,
          captureWaitMs: sandboxLifecycleTransitionWaitMs(settings),
          ...(services.waitSignal ? { waitSignal: services.waitSignal } : {}),
        })
    : undefined;
  const afterProcessMutation = homeLease
    ? async ({
        op,
        process,
        admission,
        outcome,
      }: {
        op: string;
        backend: ResolvedActiveBackend;
        process: RoutingRetainedProcess;
        admission: unknown;
        outcome: "resolved" | "rejected";
        result?: unknown;
      }): Promise<void> => {
        if (
          !admission ||
          typeof admission !== "object" ||
          typeof (admission as Partial<SandboxWorkspaceMutationAdmission>).id !== "string" ||
          typeof (admission as Partial<SandboxWorkspaceMutationAdmission>).workspaceGeneration !==
            "number"
        ) {
          throw new Error("API retained-process mutation settlement lacked its exact admission");
        }
        try {
          await verifyRetainedProcessMutationSettlement(db, {
            accountId: ids.accountId,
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
              accountId: ids.accountId,
              workspaceId: ids.workspaceId,
              admission: admission as SandboxWorkspaceMutationAdmission,
              operation: op,
              outcome,
            })
          ) {
            throw new RoutingMutationOutputRejectedError(op, error.code, { cause: error });
          }
          throw error;
        }
      }
    : undefined;
  const settleProcess = homeLease
    ? async ({
        backend,
        process,
        proof,
      }: {
        backend: ResolvedActiveBackend;
        process: RoutingRetainedProcess;
        proof: RoutingRetainedProcessTerminalProof;
      }): Promise<void> => {
        if (
          backend.sandboxId !== null ||
          backend.leaseEpoch === undefined ||
          backend.providerInstanceId === undefined ||
          backend.activeEpoch === undefined
        ) {
          return;
        }
        const durable = await getRetainedProcess(db, {
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          processId: process.id,
        });
        if (!durable || !directRetainedProcessMatchesBackend(durable, process, backend)) {
          throw new Error(
            "API retained-process settlement lost its exact durable backend identity",
          );
        }
        const settlement = await settleRetainedProcess(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          processId: process.id,
          expected: retainedProcessSettlementIdentity(durable),
          outcome: proof.outcome,
          exitCode: proof.exitCode,
          reason: proof.reason,
          idleGraceMs: settings.sandboxIdleGraceMs,
        });
        if (settlement.backgroundCommandEvents.length > 0 && bus) {
          await bus
            .publish(ids.workspaceId, ids.sessionId, settlement.backgroundCommandEvents)
            .catch(() => undefined);
        }
        await signalBackgroundCommandWakes(
          settlement.backgroundCommandWakes,
          backgroundCommandWakeSender(services.wakeSessionWorkflow),
        );
      }
    : undefined;
  const resolver = makeActiveBackendResolver({
    workspaceId: ids.workspaceId,
    defaultBackend: homeSession,
    defaultKind: established.backendId,
    getSandbox: async (sandboxId): Promise<RoutableSandbox | null> => {
      const authority = await resolveMachineAuthority();
      const sandbox = await getChannelAMachineSandbox(
        db,
        {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
        },
        authority,
        sandboxId,
      );
      return sandbox
        ? {
            id: sandbox.id,
            workspaceId: sandbox.workspaceId,
            kind: sandbox.kind,
            name: sandbox.name,
            enrollmentId: sandbox.enrollmentId,
          }
        : null;
    },
    controlRpcFactory: controlRpcFactory(bus),
    resolveSelfhostedConnection: async (sandbox) =>
      resolveSelfhostedConnection(
        services,
        {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
        },
        await resolveMachineAuthority(),
        sandbox,
      ),
    waitingSelfhostedConnectionInstance: async (sandbox) =>
      sandbox.enrollmentId
        ? await waitingConnectionInstance(db, {
            workspaceId: sandbox.workspaceId,
            enrollmentId: sandbox.enrollmentId,
          })
        : null,
    relay: relayConfigFromSettings(settings),
    selfhostedTimeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
    selfhostedExecTimeoutMs: settings.sandboxSelfhostedExecTimeoutMs,
    selfhostedAbandonCommand: abandonCommand,
    selfhostedRetainInternalJob: retainInternalJob,
    ...(ids.pinnedSelfhosted
      ? {
          pinnedSelfhosted: {
            sandboxId: ids.pinnedSelfhosted.sandboxId,
            epoch: ids.pinnedSelfhosted.epoch,
            session: homeSession,
          },
        }
      : {}),
    ...(homeLease
      ? {
          resolveDefaultBackend: async () => ({
            session: homeSession,
            sandboxId: null,
            kind: established.backendId,
            leaseEpoch: homeLease.leaseEpoch,
            providerInstanceId: homeLease.instanceId,
          }),
        }
      : {}),
  });

  const proxy = new RoutingSandboxSession({
    providerSupervisionReady: async () =>
      settings.modalCommandSupervisionEnabled && (await supervisedCommandProtocolReady(db)),
    providerCommandHandle: (value) =>
      value && typeof value === "object"
        ? (value as PersistableMutationAdmission).admission?.workspaceGeneration
        : undefined,
    providerCommandPersistence: (process) =>
      retainedProviderCommandPersistence(
        db,
        {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sessionId: ids.sessionId,
          processId: process.id,
        },
        bus ? (events) => bus.publish(ids.workspaceId, ids.sessionId, events) : undefined,
      ),
    captureProcessOutput: async ({ process, chunkId, chunk, stream, streamFidelity }) => {
      const events = await appendSessionCommandOutput(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: ids.sessionId,
        commandId: process.id,
        chunkId,
        chunk,
        stream,
        streamFidelity,
      });
      if (events.length && bus)
        await bus.publish(ids.workspaceId, ids.sessionId, events).catch(() => undefined);
    },
    bindActiveRouteOnFirstResolve: true,
    defaultResolved: {
      session: homeSession,
      sandboxId: null,
      kind: established.backendId,
      ...(homeLease
        ? {
            leaseEpoch: homeLease.leaseEpoch,
            providerInstanceId: homeLease.instanceId,
          }
        : {}),
    },
    readPointer: async () => {
      if (!routingEnabled(settings)) {
        return { activeSandboxId: null, activeEpoch: 0 };
      }
      if (ids.pinnedSelfhosted?.named) {
        return {
          activeSandboxId: ids.pinnedSelfhosted.sandboxId,
          activeEpoch: ids.pinnedSelfhosted.epoch,
        };
      }
      const pointer = await readActiveSandbox(db, ids.workspaceId, ids.sessionId);
      return pointer ?? { activeSandboxId: null, activeEpoch: 0 };
    },
    resolveActiveBackend: resolver,
    ...(services.onSandboxOperation ? { onOperation: services.onSandboxOperation } : {}),
    ...(services.admitProviderCall ? { admitProviderCall: services.admitProviderCall } : {}),
    ...(services.trackWorkspaceMutation
      ? { trackWorkspaceMutation: services.trackWorkspaceMutation }
      : {}),
    ...(services.onSandboxCaptureWait ? { onCaptureWait: services.onSandboxCaptureWait } : {}),
    ...(beforeMutation ? { beforeMutation } : {}),
    ...(afterMutation ? { afterMutation } : {}),
    ...(beforeProcessMutation ? { beforeProcessMutation } : {}),
    ...(afterProcessMutation ? { afterProcessMutation } : {}),
    ...(settleProcess ? { settleProcess } : {}),
    ...(homeLease
      ? {
          onDefaultBackendError: async ({ error }: { error: unknown }) => {
            if (!isProviderSandboxGoneDuringRoutedOperation(homeLease.backend, error)) return null;
            const marked = await markWarmLeaseInstanceLost(db, {
              accountId: ids.accountId,
              workspaceId: ids.workspaceId,
              sandboxGroupId: homeLease.sandboxGroupId,
              expectedEpoch: homeLease.leaseEpoch,
              expectedInstanceId: homeLease.instanceId,
              expectedBackend: homeLease.backend,
              diagnostic: "provider_not_found_during_routed_operation",
            });
            if (marked.status === "marked" && bus) {
              await publishDurableEventsBySession(
                bus,
                ids.workspaceId,
                marked.backgroundCommandEvents,
              );
              await appendAndPublishEvents(db, bus, ids.workspaceId, ids.sessionId, [
                {
                  type: "sandbox.box.lost",
                  payload: { sandboxId: homeLease.instanceId },
                },
              ]).catch(() => undefined);
            }
            if (marked.status === "marked") {
              await signalBackgroundCommandWakes(
                marked.backgroundCommandWakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
            }
            const lease = marked.lease;
            const restore = lease?.recovery.restore.status;
            return {
              leaseEpoch: lease?.leaseEpoch ?? homeLease.leaseEpoch,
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
