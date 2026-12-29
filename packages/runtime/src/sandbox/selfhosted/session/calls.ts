// `Manifest` from the ALLOWED sandbox-leaf entrypoint (`@openai/agents/sandbox`
// re-exports `@openai/agents-core/sandbox`, which exports the Manifest class) —
// NOT the agent-loop `@openai/agents` root the sandbox leaf forbids. The live
// `state.manifest` slice the @openai/agents SDK reads per turn must be a real
// Manifest (see the `state` field below); selfhosted exec routes over NATS and
// does not use the manifest, but the SDK requires it present + well-formed.
import { Manifest } from "@openai/agents/sandbox";
import {
  type ControlRequest,
  type ControlResponse,
  ErrorCode,
  type OperationResourcePolicy,
} from "@opengeni/agent-proto";
import type { ShellDialect } from "@opengeni/vaults";
import { shellDialectFor } from "../../secret-delivery";
import type { ConnectionCurrent } from "../control-replay";
import {
  type ControlRpc,
  SelfhostedControlError,
  type UnresponsiveAgentRecovery,
  agentErrorToControlError,
  connectionReplacedAgentError,
  drainingExhaustedError,
  subjectFor,
} from "../control-rpc";
import { selfhostedFaultClass } from "../fault-rendering";
import type { SelfhostedOpObservation, SelfhostedOpObserver } from "../op-observer";
import { OpStreamExecClient } from "../op-stream";
import {
  type SelfhostedRetryClock,
  decideSelfhostedRetry,
  defaultSelfhostedRetryClock,
} from "../retry-policy";
import type { SelfhostedSession } from "../session";
import {
  connectedMachineWorkspaceRootsEqual,
  resolveConnectedMachinePath,
} from "../workspace-path";
import { SELFHOSTED_DEFAULT_TIMEOUT_MS, normalizeOperationResourcePolicy } from "./constants";
import { runAsForRunner, runAsUnsupportedError } from "./run-as";
import {
  type RetainedOpStreamOutput,
  type SelfhostedOpStreamDeps,
  type SelfhostedRelayConfig,
  type SelfhostedSessionDeps,
  SelfhostedWorkspaceRootChangedError,
} from "./types";

/** Sends operations to a connected machine: which agent answers, what it supports, and whether a call may still start. @internal */
export class SelfhostedCalls {
  /** "compute" for a compute sandbox's agent session (a subclass). */
  readonly backendId: "selfhosted" | "compute" = "selfhosted";
  readonly workspaceId: string;
  readonly controlWorkspaceId: string;
  readonly agentId: string;
  protected readonly controlRpc: ControlRpc;
  /** Attempt scopes this session wrote `{{secretfile:…}}` files under. */
  protected readonly secretScopes = new Set<string>();
  protected readonly relay: SelfhostedRelayConfig;
  protected readonly terminalScopeId: string;
  protected readonly epoch: number;
  protected readonly timeoutMs: number;
  /** The exec process deadline (0 = none; omission is legacy embedding behavior). */
  protected readonly execTimeoutMs: number | undefined;
  private readonly retryClock: SelfhostedRetryClock;
  private readonly onOp: SelfhostedOpObserver | undefined;
  private readonly subject: string;
  /** Command clients are admission-snapshot-bound. Keep them through the turn-end
   * durability hook; never retarget an already-admitted operation on reconnect. */
  protected readonly opStreamClients = new Map<string, OpStreamExecClient>();
  protected readonly inFlightOpStreamClients = new Map<string, OpStreamExecClient>();
  /** Each command of this session from its op id's mint until it settles. A
   *  cancel aborts its entry: admission (which may wait for a box's recovery)
   *  ends at once, and no later admission of it, after a start that reached
   *  no agent, is made. */
  protected readonly commandsStopping = new Map<string, AbortController>();
  protected readonly inFlightOpStreamOutput = new Map<string, RetainedOpStreamOutput>();
  protected readonly ownedCommandReaders = new Map<string, () => Promise<void>>();
  protected readonly commandRefreshes = new Map<string, Promise<void>>();
  protected readonly defaultOpStreamClient: OpStreamExecClient | undefined;
  /** Exact host-native root bound for this session/attempt. */
  readonly workspaceRoot: string;
  protected readonly transientExecEnvironment:
    | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
    | undefined;
  private readonly resourcePolicy: OperationResourcePolicy | undefined;
  private readonly resourcePolicySupported: boolean;
  private readonly operationCpuQuotaSupported: boolean;
  private readonly transactionalFsWriteSupported: boolean;
  private readonly transactionalFsWriteMachineSupported: boolean;
  private readonly browserControlHttpSupported: boolean;
  private readonly fileFetchSupported: boolean;
  private readonly fileSendSupported: boolean;
  private readonly runAsSupported: boolean;
  /** The runner advertised the per-command GitHub gateway proxy when this session was built. */
  readonly githubGatewayProxySupported: boolean;
  protected readonly githubGatewayRequired: boolean;
  private readonly defaultOpStream: SelfhostedOpStreamDeps | undefined;
  private readonly connectionInstanceId: string;
  private readonly resolveOperationAdmission: SelfhostedSessionDeps["resolveOperationAdmission"];
  private readonly liveConnectionInstance: (() => Promise<string | null>) | undefined;
  private readonly waitingConnectionInstance: (() => Promise<string | null>) | undefined;
  protected readonly adoptBackgroundCommand:
    | SelfhostedSessionDeps["adoptBackgroundCommand"]
    | undefined;
  protected readonly abandonCommand: SelfhostedSessionDeps["abandonCommand"] | undefined;
  protected readonly retainInternalJob: SelfhostedSessionDeps["retainInternalJob"] | undefined;
  protected readonly settleBackgroundCommand:
    | SelfhostedSessionDeps["settleBackgroundCommand"]
    | undefined;
  protected readonly captureBackgroundCommandOutput: SelfhostedSessionDeps["captureBackgroundCommandOutput"];

  /**
   * The structural `state` slice consumers read. `agentId`/`instanceId` serve the
   * channel-a `readInstanceId` + docker-network decoration (the agentId IS the
   * identity). `manifest` is the slice the @openai/agents SDK reads AND writes per
   * turn (serializeManifestEnvironment / validateProvidedSessionManifestUpdate read
   * `manifest.root` + iterate `manifest.environment`; providedSessionManifest WRITES
   * `state.manifest = next`). It must be a real, MUTABLE Manifest field — when the
   * RoutingSandboxSession proxy resolves THIS as the active backend it returns
   * `session.state` BY REFERENCE, so the SDK's read and write must both land on a
   * well-formed Manifest here (defined `root`, object `environment`). Without it the
   * SDK crashes with `undefined is not an object (evaluating 'current.root')`.
   *
   * `manifest` is intentionally a plain mutable field (not `readonly`) so the SDK's
   * `state.manifest = next` write succeeds. It is NOT part of the persistable state
   * (`serializeSessionState` round-trips `{agentId}` only).
   *
   * `environment` is the SDK `SandboxSessionState.environment` (a `Record<string,
   * string>`). It MUST be present because the GROUP box's client serializes THIS
   * (the active backend's) state at end-of-turn — the non-owned injected session is
   * serialized via the CONFIGURED client (modal in prod), NOT the selfhosted client.
   * Modal's `serializeRemoteSandboxSessionState` does `Object.entries(state.environment)`;
   * an absent field crashes the post-turn RunState serialize with "Object.entries
   * requires that input parameter not be null or undefined". It carries the run's
   * threaded environment (or `{}`). The resulting modal-tagged envelope is inert for
   * selfhosted (resume re-addresses the machine by agentId via the lease pointer,
   * never from this SDK envelope), so its only job is to not crash the serialize.
   */
  readonly state: {
    agentId: string;
    instanceId: string;
    manifest: Manifest;
    environment: Record<string, string>;
  };

  constructor(deps: SelfhostedSessionDeps) {
    if (typeof deps.workspaceRoot !== "string" || deps.workspaceRoot.length === 0) {
      throw new TypeError("Connected Machine workspaceRoot is required");
    }
    const workspaceRoot = resolveConnectedMachinePath(deps.workspaceRoot, undefined);
    if (workspaceRoot !== deps.workspaceRoot) {
      throw new TypeError("Connected Machine workspaceRoot must be a normalized absolute path");
    }
    this.workspaceId = deps.workspaceId;
    this.controlWorkspaceId = deps.controlWorkspaceId ?? deps.workspaceId;
    this.agentId = deps.agentId;
    this.controlRpc = deps.controlRpc;
    this.relay = deps.relay;
    this.terminalScopeId = deps.terminalScopeId ?? "";
    this.epoch = deps.epoch ?? 0;
    this.timeoutMs = deps.timeoutMs ?? SELFHOSTED_DEFAULT_TIMEOUT_MS;
    this.execTimeoutMs = deps.execTimeoutMs;
    this.retryClock = deps.retryClock ?? defaultSelfhostedRetryClock;
    this.onOp = deps.onOp;
    this.subject = subjectFor(this.controlWorkspaceId, deps.agentId, deps.connectionInstanceId);
    this.workspaceRoot = workspaceRoot;
    this.transientExecEnvironment = deps.transientExecEnvironment;
    this.resourcePolicy = normalizeOperationResourcePolicy(deps.operationResourcePolicy);
    this.resourcePolicySupported = deps.operationResourcePolicySupported === true;
    this.operationCpuQuotaSupported = deps.operationCpuQuotaSupported === true;
    this.transactionalFsWriteSupported = deps.transactionalFsWriteSupported === true;
    this.transactionalFsWriteMachineSupported = deps.transactionalFsWriteMachineSupported === true;
    this.browserControlHttpSupported = deps.browserControlHttpSupported === true;
    this.fileFetchSupported = deps.fileFetchSupported === true;
    this.fileSendSupported = deps.fileSendSupported === true;
    this.runAsSupported = deps.runAsSupported === true;
    this.githubGatewayProxySupported = deps.githubGatewayProxySupported === true;
    this.githubGatewayRequired = deps.githubGatewayRequired === true;
    this.defaultOpStream = deps.opStream;
    this.connectionInstanceId = deps.connectionInstanceId;
    this.resolveOperationAdmission = deps.resolveOperationAdmission;
    const resolveAdmission = deps.resolveOperationAdmission;
    this.liveConnectionInstance =
      deps.liveConnectionInstance ??
      (resolveAdmission
        ? async () => (await resolveAdmission())?.connectionInstanceId ?? null
        : undefined);
    this.waitingConnectionInstance = deps.waitingConnectionInstance;
    this.adoptBackgroundCommand = deps.adoptBackgroundCommand;
    const adopt = deps.adoptBackgroundCommand;
    this.abandonCommand =
      deps.abandonCommand ??
      (adopt ? async (command) => await adopt({ ...command, abandoned: true }) : undefined);
    this.retainInternalJob = deps.retainInternalJob;
    this.settleBackgroundCommand = deps.settleBackgroundCommand;
    this.captureBackgroundCommandOutput = deps.captureBackgroundCommandOutput;
    // A pre-admission tombstone is safe only for a static connection. Dynamic
    // sessions must never route an unknown op id through their constructor's
    // potentially stale connection after a reconnect.
    this.defaultOpStreamClient =
      deps.opStream && !deps.resolveOperationAdmission
        ? this.opStreamClientFor({
            controlWorkspaceId: this.controlWorkspaceId,
            connectionInstanceId: deps.connectionInstanceId,
            subject: this.subject,
            resourcePolicy: this.resourcePolicy,
            opStream: deps.opStream,
            transactionalFsWriteSupported: this.transactionalFsWriteSupported,
            transactionalFsWriteMachineSupported: this.transactionalFsWriteMachineSupported,
            browserControlHttpSupported: this.browserControlHttpSupported,
            fileFetchSupported: this.fileFetchSupported,
            fileSendSupported: this.fileSendSupported,
            runAsSupported: this.runAsSupported,
            githubGatewayProxySupported: this.githubGatewayProxySupported,
          })
        : undefined;
    // A valid Manifest whose root is the machine's actual effective root. There
    // is no virtual /workspace alias and no path translation layer. `environment`
    // is the run's declared
    // sandbox environment — the SAME object the worker turn threads into the agent's
    // TARGET manifest — so the agent's manifest describes this session (the SDK no
    // longer refuses a run over an environment difference). `entries: {}` because the
    // selfhosted machine already owns its filesystem (no SDK materialization; exec
    // routes over NATS). Omitted env (the negotiation-only / test path) defaults to
    // `{}` — no turn manifest is applied there.
    this.state = {
      agentId: deps.agentId,
      instanceId: deps.agentId,
      manifest: new Manifest({
        root: deps.workspaceRoot,
        entries: {},
        environment: deps.environment ?? {},
      }),
      // The SDK `SandboxSessionState.environment` — the run's threaded env (or `{}`).
      // The group client's end-of-turn serialize reads `state.environment` directly
      // (Object.entries), so it must be a defined object, not absent.
      environment: deps.environment ?? {},
    };
  }

  /** Invoke the injected per-op observer, guarded: a telemetry tap must NEVER break
   *  an op (a throwing sink is swallowed). No-op when no observer is wired. */
  protected emitOp(observation: SelfhostedOpObservation): void {
    if (!this.onOp) {
      return;
    }
    try {
      this.onOp(observation);
    } catch {
      // A telemetry sink must never surface into the op path.
    }
  }

  protected emitExecFailure(error: SelfhostedControlError, startedAt: number): void {
    this.emitOp({
      op: "exec",
      outcome: "failed",
      healed: false,
      retries: 0,
      durationMs: Date.now() - startedAt,
      code: error.code,
      reason: error.reason,
      neverSent: error.neverSent,
      machineId: this.agentId,
      faultClass: selfhostedFaultClass(error),
    });
  }

  private assertResourcePolicySupported(
    policy: OperationResourcePolicy | undefined,
    memorySupported: boolean,
    cpuSupported: boolean,
  ): void {
    const memoryConfigured =
      policy?.memoryMaxBytes !== undefined || policy?.memoryHighBytes !== undefined;
    if (memoryConfigured && !memorySupported) {
      throw new SelfhostedControlError({
        message:
          "This Connected Machine has an operation memory policy, but its current runner, OS, or service configuration cannot enforce it. Update or reconfigure the installation, or clear the memory policy before executing commands.",
        code: ErrorCode.ERROR_CODE_UNSUPPORTED,
        reason: null,
        retryable: false,
      });
    }
    if (policy?.cpuMaxMillicores !== undefined && (!memorySupported || !cpuSupported)) {
      throw new SelfhostedControlError({
        message:
          "This Connected Machine has an operation CPU policy, but its current runner, OS, or service configuration cannot enforce CPU quotas. Update or reconfigure the installation, or clear the CPU policy before executing commands.",
        code: ErrorCode.ERROR_CODE_UNSUPPORTED,
        reason: null,
        retryable: false,
      });
    }
  }

  /** A person's own machine, or null for a compute sandbox. */
  private connectedMachineId(): string | null {
    return this.backendId === "selfhosted" ? this.agentId : null;
  }

  protected async admitOperation(
    commandPolicy: boolean,
    noWake = false,
  ): Promise<{
    noWake?: boolean;
    transactionalFsWriteSupported: boolean;
    transactionalFsWriteMachineSupported: boolean;
    browserControlHttpSupported: boolean;
    fileFetchSupported: boolean;
    fileSendSupported: boolean;
    runAsSupported: boolean;
    githubGatewayProxySupported: boolean;
    controlWorkspaceId: string;
    connectionInstanceId: string;
    subject: string;
    resourcePolicy: OperationResourcePolicy | undefined;
    opStream: SelfhostedOpStreamDeps | undefined;
  }> {
    if (!this.resolveOperationAdmission) {
      if (commandPolicy) {
        this.assertResourcePolicySupported(
          this.resourcePolicy,
          this.resourcePolicySupported,
          this.operationCpuQuotaSupported,
        );
      }
      return {
        noWake,
        controlWorkspaceId: this.controlWorkspaceId,
        connectionInstanceId: this.connectionInstanceId,
        subject: this.subject,
        resourcePolicy: commandPolicy ? this.resourcePolicy : undefined,
        opStream: this.defaultOpStream,
        transactionalFsWriteSupported: this.transactionalFsWriteSupported,
        transactionalFsWriteMachineSupported: this.transactionalFsWriteMachineSupported,
        browserControlHttpSupported: this.browserControlHttpSupported,
        fileFetchSupported: this.fileFetchSupported,
        fileSendSupported: this.fileSendSupported,
        runAsSupported: this.runAsSupported,
        githubGatewayProxySupported: this.githubGatewayProxySupported,
      };
    }

    const resolved = await this.resolveOperationAdmission(noWake ? { noWake } : undefined);
    if (!resolved) {
      throw new SelfhostedControlError({
        message: "The Connected Machine has no authoritative live runner connection.",
        code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
        reason: "agent_offline",
        retryable: false,
        agentOffline: true,
        offlineConnectedMachineId: this.connectedMachineId(),
      });
    }
    if (!connectedMachineWorkspaceRootsEqual(resolved.workspaceRoot, this.workspaceRoot)) {
      throw new SelfhostedWorkspaceRootChangedError(this.workspaceRoot, resolved.workspaceRoot);
    }
    const resourcePolicy = normalizeOperationResourcePolicy(resolved.operationResourcePolicy);
    if (commandPolicy) {
      this.assertResourcePolicySupported(
        resourcePolicy,
        resolved.operationResourcePolicySupported,
        resolved.operationCpuQuotaSupported,
      );
    }
    return {
      noWake,
      controlWorkspaceId: resolved.workspaceId ?? this.controlWorkspaceId,
      connectionInstanceId: resolved.connectionInstanceId,
      subject: subjectFor(
        resolved.workspaceId ?? this.controlWorkspaceId,
        this.agentId,
        resolved.connectionInstanceId,
      ),
      resourcePolicy: commandPolicy ? resourcePolicy : undefined,
      opStream: resolved.opStream,
      transactionalFsWriteSupported: resolved.transactionalFsWriteSupported === true,
      transactionalFsWriteMachineSupported: resolved.transactionalFsWriteMachineSupported === true,
      browserControlHttpSupported: resolved.browserControlHttpSupported === true,
      fileFetchSupported: resolved.fileFetchSupported === true,
      fileSendSupported: resolved.fileSendSupported === true,
      runAsSupported: resolved.runAsSupported === true,
      githubGatewayProxySupported: resolved.githubGatewayProxySupported === true,
    };
  }

  protected async admitCommand(): Promise<
    Awaited<ReturnType<SelfhostedSession["admitOperation"]>>
  > {
    return await this.admitOperation(true);
  }

  /** Whether a requested `runAs` must be honored rather than dropped for a
   * runner that does not advertise run-as. A Connected Machine keeps its legacy
   * behavior (commands and reads run as the runner's own account; writes are
   * refused); a session whose sandbox requires run-as overrides this. */
  protected get runAsRequired(): boolean {
    return false;
  }

  /** The exec `runAs` for a dispatch admission (see `runAsForRunner`). */
  protected execRunAs(runAs: string, runAsSupported: boolean): string {
    if (!runAs || runAsSupported) return runAs;
    if (this.runAsRequired) throw runAsUnsupportedError(false);
    return "";
  }

  /** What this session does about a machine whose agent left a command's
   *  start unanswered for the op stream's bound. A Connected Machine is the
   *  person's own, so nothing: they are told it is offline. A compute box may
   *  be restarted (see `ComputeSandboxSession`). */
  protected async recoverUnresponsiveAgent(): Promise<UnresponsiveAgentRecovery | null> {
    return null;
  }

  /** Whether the live runner honors per-request `runAs` right now. */
  protected async liveRunAsSupported(): Promise<boolean> {
    return (await this.admitOperation(false)).runAsSupported;
  }

  /** A proven-unstarted op-stream retry may reuse its stable op id, but it must
   * not reuse mutable authorization or silently retarget the command. Require a
   * fresh admission for the exact same physical route and effective policy;
   * callers can start a later operation against a newly resolved route. Returns
   * the route's current connection generation, which the start compares with
   * the one it was admitted under.
   *
   * The same machine whose agent now holds a new connection is not a route
   * change: its agent was replaced (a Connected Machine's agent restarted, a
   * compute box's agent reconnected through its host) before this start was
   * sent on the connection it was admitted to. That is the typed never-sent
   * replacement, so the exec is admitted again to the new connection, and
   * sandbox setup treats it as the agent liveness failure it is. */
  private async revalidateCommandAdmission(
    expected: Awaited<ReturnType<SelfhostedSession["admitCommand"]>>,
  ): Promise<string | undefined> {
    const current = await this.admitCommand();
    const samePolicy =
      current.resourcePolicy?.memoryMaxBytes === expected.resourcePolicy?.memoryMaxBytes &&
      current.resourcePolicy?.memoryHighBytes === expected.resourcePolicy?.memoryHighBytes &&
      current.resourcePolicy?.cpuMaxMillicores === expected.resourcePolicy?.cpuMaxMillicores;
    if (
      samePolicy &&
      current.controlWorkspaceId === expected.controlWorkspaceId &&
      Boolean(current.opStream) === Boolean(expected.opStream) &&
      current.connectionInstanceId !== expected.connectionInstanceId
    ) {
      throw agentErrorToControlError(connectionReplacedAgentError(true));
    }
    if (
      current.subject !== expected.subject ||
      current.connectionInstanceId !== expected.connectionInstanceId ||
      Boolean(current.opStream) !== Boolean(expected.opStream) ||
      !samePolicy
    ) {
      throw new SelfhostedControlError({
        message: "The Connected Machine route or operation policy changed before dispatch.",
        code: ErrorCode.ERROR_CODE_FENCED,
        reason: null,
        retryable: true,
        fenced: true,
      });
    }
    return current.opStream?.connectionGeneration;
  }

  /** Whether `admission`'s connection is still the agent's live one (see
   * ControlRpc). Unknown counts as current. A static session cannot tell. */
  protected connectionCurrentFor(admission: {
    connectionInstanceId: string;
  }): ConnectionCurrent | undefined {
    const live = this.liveConnectionInstance;
    if (!live) return undefined;
    const waiting = this.waitingConnectionInstance ?? live;
    return async (options) => {
      const instance = await (options?.waiting ? waiting : live)().catch(() => null);
      return instance === null || instance === admission.connectionInstanceId;
    };
  }

  protected opStreamClientFor(
    admission: Awaited<ReturnType<SelfhostedSession["admitCommand"]>>,
  ): OpStreamExecClient | undefined {
    const stream = admission.opStream;
    if (!stream) return undefined;
    const key = JSON.stringify([
      admission.controlWorkspaceId,
      admission.connectionInstanceId,
      stream.connectionGeneration ?? null,
      admission.resourcePolicy?.memoryMaxBytes ?? null,
      admission.resourcePolicy?.memoryHighBytes ?? null,
      admission.resourcePolicy?.cpuMaxMillicores ?? null,
    ]);
    const existing = this.opStreamClients.get(key);
    if (existing) return existing;
    const connectionCurrent = this.connectionCurrentFor(admission);
    const client = new OpStreamExecClient({
      workspaceId: admission.controlWorkspaceId,
      agentId: this.agentId,
      connectionInstanceId: admission.connectionInstanceId,
      epoch: this.epoch,
      controlRpc: this.controlRpc,
      rpcSubject: admission.subject,
      transport: stream.transport,
      controlTimeoutMs: this.timeoutMs,
      retryClock: this.retryClock,
      ...(admission.resourcePolicy !== undefined
        ? { resourcePolicy: admission.resourcePolicy }
        : {}),
      ...(this.resolveOperationAdmission !== undefined
        ? {
            revalidateBeforeStartRetry: async () =>
              await this.revalidateCommandAdmission(admission),
          }
        : {}),
      ...(stream.journal !== undefined ? { journal: stream.journal } : {}),
      ...(stream.windowBytes !== undefined ? { windowBytes: stream.windowBytes } : {}),
      ...(stream.ackIntervalMs !== undefined ? { ackIntervalMs: stream.ackIntervalMs } : {}),
      ...(stream.silenceTimeoutMs !== undefined
        ? { silenceTimeoutMs: stream.silenceTimeoutMs }
        : {}),
      ...(stream.reconnectHoldMs !== undefined ? { reconnectHoldMs: stream.reconnectHoldMs } : {}),
      ...(stream.startUnansweredMs !== undefined
        ? { startUnansweredMs: stream.startUnansweredMs }
        : {}),
      ...(connectionCurrent ? { connectionCurrent } : {}),
      ...(stream.outputReleaseSupported === true ? { outputReleaseSupported: true } : {}),
      ...(stream.connectionGeneration !== undefined
        ? { connectionGeneration: stream.connectionGeneration }
        : {}),
    });
    this.opStreamClients.set(key, client);
    return client;
  }

  /**
   * Issue a control op, decoding the agent's reply or throwing the mapped
   * `SelfhostedControlError` on an AgentError (incl. a synthesized offline /
   * timeout error from the transport).
   *
   * Two failure modes are retried in-place (the decision is the pure
   * `decideSelfhostedRetry` policy):
   *   - DRAINING — a pre-admission host-work backpressure rejection; the op never
   *     started, so it is safe to re-issue for ANY op kind (bounded).
   *   - a TIMEOUT / `agent_reconnecting` blip — re-issued ONCE, and ONLY for a
   *     read-only idempotent-safe op. A timed-out MUTATION is NEVER re-issued: it
   *     may already have executed on the machine (at-least-once), which would
   *     duplicate the write/command. FENCED is intentionally NOT retried here — the
   *     routing proxy retries it against a re-resolved backend under a fresh epoch.
   * Each attempt carries a FRESH `requestId` (a retry is a distinct request).
   */
  protected async call(
    op: NonNullable<ControlRequest["op"]>,
    timeoutMs = this.timeoutMs,
    admitted?: Awaited<ReturnType<SelfhostedSession["admitOperation"]>>,
  ): Promise<NonNullable<ControlResponse["result"]>> {
    const opKind = op.$case;
    // This is the last shared boundary before every request/reply provider
    // operation. Even a cached routed or pinned session must re-resolve its live
    // authority here; an already-admitted operation threads its exact snapshot.
    // Exec uses the op-stream client and never enters this helper.
    let operationAdmission = admitted ?? (await this.admitOperation(false));
    const startedAt = Date.now();
    let drainingRetries = 0;
    let timeoutRetries = 0;
    let neverSentRetries = 0;
    for (;;) {
      const req: ControlRequest = {
        requestId: crypto.randomUUID(),
        epoch: this.epoch,
        resourcePolicy: undefined,
        op: runAsForRunner(op, operationAdmission.runAsSupported, this.runAsRequired),
      };
      const connectionCurrent = this.connectionCurrentFor(operationAdmission);
      const res = await this.controlRpc.request(operationAdmission.subject, req, {
        timeoutMs,
        ...(operationAdmission.noWake ? { noWake: true } : {}),
        ...(connectionCurrent ? { connectionCurrent } : {}),
      });
      if (!res.error && res.result) {
        const retries = drainingRetries + timeoutRetries + neverSentRetries;
        this.emitOp({
          op: opKind,
          outcome: "ok",
          healed: retries > 0,
          retries,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          // A healed op's class is whichever retry budget it recovered from.
          ...(retries > 0
            ? {
                faultClass:
                  neverSentRetries > 0
                    ? "offline"
                    : drainingRetries > 0
                      ? "draining"
                      : "reconnecting",
              }
            : {}),
        });
        return res.result;
      }
      const error = res.error
        ? agentErrorToControlError(res.error, req.requestId, this.connectedMachineId())
        : agentErrorToControlError(
            {
              code: 7, // ERROR_CODE_PROTOCOL — an empty result is a protocol violation
              message: "agent returned an empty control response",
              retryable: false,
              detail: {},
            },
            req.requestId,
          );
      const decision = decideSelfhostedRetry({
        opKind,
        error,
        drainingRetries,
        timeoutRetries,
        neverSentRetries,
        jitter: this.retryClock.jitter(),
      });
      if (operationAdmission.noWake || decision.action === "fail") {
        const retries = drainingRetries + timeoutRetries + neverSentRetries;
        const encoded = Number(error.detail.encoded_bytes);
        this.emitOp({
          op: opKind,
          outcome: "failed",
          healed: false,
          retries,
          durationMs: Date.now() - startedAt,
          code: error.code,
          reason: error.reason,
          neverSent: error.neverSent,
          machineId: this.agentId,
          faultClass: selfhostedFaultClass(error),
          // Known only on a PAYLOAD_TOO_LARGE fault (the agent's encoded_bytes detail).
          ...(Number.isFinite(encoded) && error.detail.direction !== "request"
            ? { replyBytes: encoded }
            : {}),
        });
        // Fold the retry count into the DRAINING copy when we actually retried, so
        // the surfaced message reads "…retried N times first…".
        if (error.draining && drainingRetries > 0) {
          throw drainingExhaustedError(error, drainingRetries);
        }
        throw error;
      }
      await this.retryClock.sleep(decision.delayMs);
      // Every physical retry is a new provider dispatch. The retry policy has
      // already proven it safe (never-sent/draining, or read-only timeout), so
      // revalidate live authority without ever replaying an ambiguous mutation.
      operationAdmission = await this.admitOperation(false);
      // Advance the counter for the class that was retried (separate budgets).
      if (error.neverSent) {
        neverSentRetries += 1;
      } else if (error.draining) {
        drainingRetries += 1;
      } else {
        timeoutRetries += 1;
      }
    }
  }

  /** Host OS family, from the Hello workspace root (drive letter / UNC => Windows). */
  protected hostOs(): "linux" | "windows" | "unknown" {
    const root = this.workspaceRoot;
    if (/^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\")) return "windows";
    if (root.startsWith("/")) return "linux";
    return "unknown";
  }

  /** The splice dialect a command run through `shell` (or the default) uses here. */
  describeShellDialect(shell?: string): ShellDialect {
    return shellDialectFor(shell?.trim() || null, this.hostOs());
  }

  /** Host family for the browser/computer controller transport. */
  controllerHostOs(): "posix" | "windows" {
    return this.hostOs() === "windows" ? "windows" : "posix";
  }
}
