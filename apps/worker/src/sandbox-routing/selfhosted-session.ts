import type { Settings } from "@opengeni/config";
import {
  agentBackgroundCommandDeps,
  backgroundCommandWakeSender,
  waitingConnectionInstance,
} from "@opengeni/core";
import {
  type EnrollmentRecord,
  getLiveEnrollmentConnection,
  isPersonalMachineAccessRefusal,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  resolvePersonalMachineConnectionForAttempt,
  safeDatabaseErrorFacts,
} from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import {
  ActiveBackendUnresolvableError,
  type ControlRpc,
  type EstablishedSandboxSession,
  NatsControlRpc,
  NatsOpStreamTransport,
  type NatsRequestConnection,
  type RoutableSandbox,
  type SelfhostedConnectionBinding,
  type SelfhostedOpStreamDeps,
  type SelfhostedRelayConfig,
  buildSelfhostedBackendSession,
  resolveConnectedMachineWorkspaceRoot,
} from "@opengeni/runtime";
import { PersonalMachineAccessRequiredError } from "../activities/agent-turn/machine-access";
import type { RoutingWiringIds, RoutingWiringServices } from "./wiring";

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
export function selfhostedResolverTimeouts(settings: Settings): {
  selfhostedTimeoutMs: number;
  selfhostedExecTimeoutMs: number;
} {
  const { timeoutMs, execTimeoutMs } = selfhostedTimeoutsFromSettings(settings);
  return {
    selfhostedTimeoutMs: timeoutMs,
    selfhostedExecTimeoutMs: execTimeoutMs,
  };
}

/** Build the selfhosted `ControlRpc` over the events bus's request/reply
 *  connection. A null bus / unconfigured NATS yields a NatsControlRpc whose
 *  connection factory returns null → agent_offline on every op (never a throw). */
export function controlRpcFactory(bus: EventBus | undefined): () => ControlRpc {
  return () =>
    new NatsControlRpc(async (): Promise<NatsRequestConnection | null> => {
      if (!bus) {
        return null;
      }
      return bus.getRequestConnection();
    });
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
  fileFetchSupported?: boolean;
  fileSendSupported?: boolean;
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
    fileFetchSupported: enrollment.agentCapabilities.fileFetch === true,
    fileSendSupported: enrollment.agentCapabilities.fileSend === true,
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

/** The model sees a failed authority check as tool text. A refusal to use the
 * machine says so in plain words (and that it is turned off here, when
 * that is why); any other failure is rethrown unchanged. Either way the reason
 * is logged and the driver error stays attached as `cause`. */
async function resolvePersonalMachineConnectionWithDiagnostics(
  services: Pick<RoutingWiringServices, "db" | "observability">,
  input: Parameters<typeof resolvePersonalMachineConnectionForAttempt>[1],
  machineName: string | null,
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
    if (isPersonalMachineAccessRefusal(error))
      throw new PersonalMachineAccessRequiredError(machineName, { cause: error });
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
export async function resolveRoutedMachineConnection(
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
    return await resolvePersonalMachineConnectionWithDiagnostics(
      services,
      {
        accountId: authority.accountId,
        workspaceId: ids.workspaceId,
        subjectId: authority.subjectId,
        sessionId: ids.sessionId,
        turnId: authority.turnId,
        attemptId: authority.attemptId,
        executionGeneration: authority.executionGeneration,
        enrollmentId: sandbox.enrollmentId,
        requireActiveSandbox: true,
      },
      sandbox.name,
    );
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
    fileFetchSupported: args.fileFetchSupported === true,
    fileSendSupported: args.fileSendSupported === true,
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
            ? await resolvePersonalMachineConnectionWithDiagnostics(
                services,
                {
                  accountId: args.personalMachineAttempt.accountId,
                  workspaceId: args.workspaceId,
                  subjectId: args.personalMachineAttempt.subjectId,
                  sessionId: args.personalMachineAttempt.sessionId,
                  turnId: args.personalMachineAttempt.turnId,
                  attemptId: args.personalMachineAttempt.attemptId,
                  executionGeneration: args.personalMachineAttempt.executionGeneration,
                  enrollmentId: args.agentId,
                  requireActiveSandbox: true,
                },
                null,
              )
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
    waitingConnectionInstance: async () =>
      await waitingConnectionInstance(db, {
        workspaceId: args.controlWorkspaceId ?? args.workspaceId,
        enrollmentId: args.agentId,
      }),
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
