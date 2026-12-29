import type { ControlRpc } from "../control-rpc";
import type { SelfhostedOpObserver } from "../op-observer";
import { SelfhostedSession } from "../session";
import type {
  SelfhostedOpStreamDeps,
  SelfhostedOperationAdmission,
  SelfhostedOperationResourcePolicy,
  SelfhostedRelayConfig,
  SelfhostedSessionDeps,
  SelfhostedSessionState,
} from "./types";

/**
 * The selfhosted SDK-client surface the registry builds. `backendId:"selfhosted"`
 * (the resume-fence field asserted against the descriptor). `create()`/`resume()`
 * return a `SelfhostedSession` bound to `{workspaceId, agentId, controlRpc}`.
 *
 * `create()` and `resume()` are IDENTICAL for selfhosted — there is no box to
 * provision (the machine already exists); both just bind a session to the live
 * subject. `serializeSessionState`/`deserializeSessionState` round-trip
 * `{agentId}` only.
 *
 * The `controlRpc` is constructed LAZILY via an injected factory (defaulting to
 * `NatsControlRpc`); a session built before NATS is configured surfaces
 * `agent_offline` on its first op rather than failing at construction.
 */
export class SelfhostedSandboxClient {
  readonly backendId = "selfhosted" as const;
  readonly supportsDefaultOptions = false;
  private readonly workspaceId: string;
  private readonly controlWorkspaceId: string | undefined;
  private readonly relay: SelfhostedRelayConfig;
  private readonly controlRpcFactory: () => ControlRpc;
  private readonly defaultAgentId: string | undefined;
  private readonly connectionInstanceId: string | undefined;
  private readonly terminalScopeId: string | undefined;
  private readonly epoch: number | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly execTimeoutMs: number | undefined;
  private readonly environment: Record<string, string> | undefined;
  private readonly transientExecEnvironment:
    | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
    | undefined;
  private readonly workspaceRoot: string;
  private readonly operationResourcePolicy: SelfhostedOperationResourcePolicy | undefined;
  private readonly operationResourcePolicySupported: boolean | undefined;
  private readonly operationCpuQuotaSupported: boolean | undefined;
  private readonly transactionalFsWriteSupported: boolean | undefined;
  private readonly transactionalFsWriteMachineSupported: boolean | undefined;
  private readonly browserControlHttpSupported: boolean | undefined;
  private readonly fileFetchSupported: boolean | undefined;
  private readonly fileSendSupported: boolean | undefined;
  private readonly runAsSupported: boolean | undefined;
  private readonly githubGatewayProxySupported: boolean | undefined;
  private readonly resolveOperationAdmission:
    | (() => Promise<SelfhostedOperationAdmission | null>)
    | undefined;
  private readonly waitingConnectionInstance: SelfhostedSessionDeps["waitingConnectionInstance"];
  private readonly adoptBackgroundCommand:
    | SelfhostedSessionDeps["adoptBackgroundCommand"]
    | undefined;
  private readonly abandonCommand: SelfhostedSessionDeps["abandonCommand"] | undefined;
  private readonly retainInternalJob: SelfhostedSessionDeps["retainInternalJob"] | undefined;
  private readonly settleBackgroundCommand:
    | SelfhostedSessionDeps["settleBackgroundCommand"]
    | undefined;
  private readonly captureBackgroundCommandOutput: SelfhostedSessionDeps["captureBackgroundCommandOutput"];
  private readonly onOp: SelfhostedOpObserver | undefined;
  private readonly opStream: SelfhostedOpStreamDeps | undefined;
  private controlRpcMemo: ControlRpc | undefined;

  constructor(opts: {
    workspaceId: string;
    controlWorkspaceId?: string;
    relay: SelfhostedRelayConfig;
    /** Lazily build the ControlRpc (defaults to NatsControlRpc in the provider). */
    controlRpcFactory: () => ControlRpc;
    /** Exact effective host-native root threaded into every bound session. */
    workspaceRoot: string;
    /** The agentId a bare create()/resume() (no state) binds to. Optional: the
     *  resume path supplies it via deserializeSessionState. */
    agentId?: string;
    /** Exact live daemon process. Optional only for the inert registry client;
     *  any live create()/resume() fails closed until one is bound. */
    connectionInstanceId?: string;
    /** Stable terminal identity (normally the durable Opengeni session id). */
    terminalScopeId?: string;
    epoch?: number;
    /** The control-op timeout threaded into every bound session. */
    timeoutMs?: number;
    /** The exec process deadline threaded into every bound session (distinct from
     *  `timeoutMs`; 0 means no duration deadline, while omission preserves the
     *  historical control-timeout value fallback for embedding callers). */
    execTimeoutMs?: number;
    operationResourcePolicy?: SelfhostedOperationResourcePolicy;
    operationResourcePolicySupported?: boolean;
    operationCpuQuotaSupported?: boolean;
    transactionalFsWriteSupported?: boolean;
    transactionalFsWriteMachineSupported?: boolean;
    browserControlHttpSupported?: boolean;
    fileFetchSupported?: boolean;
    fileSendSupported?: boolean;
    runAsSupported?: boolean;
    githubGatewayProxySupported?: boolean;
    resolveOperationAdmission?: () => Promise<SelfhostedOperationAdmission | null>;
    waitingConnectionInstance?: SelfhostedSessionDeps["waitingConnectionInstance"];
    adoptBackgroundCommand?: SelfhostedSessionDeps["adoptBackgroundCommand"];
    abandonCommand?: SelfhostedSessionDeps["abandonCommand"];
    retainInternalJob?: SelfhostedSessionDeps["retainInternalJob"];
    settleBackgroundCommand?: SelfhostedSessionDeps["settleBackgroundCommand"];
    captureBackgroundCommandOutput?: SelfhostedSessionDeps["captureBackgroundCommandOutput"];
    /** The run's declared sandbox environment, threaded into every bound session's
     *  `state.manifest.environment` so the agent's manifest describes the bound
     *  session. See SelfhostedSessionDeps.environment.
     *  Omitted → `{}` (the negotiation-only path; no turn manifest is applied). */
    environment?: Record<string, string>;
    /** Attempt-local child-process environment; never persisted or manifested. */
    transientExecEnvironment?: () =>
      | Readonly<Record<string, string>>
      | Promise<Readonly<Record<string, string>>>;
    /** The per-op observer threaded into every bound session (out-of-band telemetry). */
    onOp?: SelfhostedOpObserver;
    /** The op-stream exec transport threaded into every bound session (present
     *  = enabled; see SelfhostedOpStreamDeps). */
    opStream?: SelfhostedOpStreamDeps;
  }) {
    this.workspaceId = opts.workspaceId;
    this.controlWorkspaceId = opts.controlWorkspaceId;
    this.relay = opts.relay;
    this.controlRpcFactory = opts.controlRpcFactory;
    this.workspaceRoot = opts.workspaceRoot;
    this.defaultAgentId = opts.agentId;
    this.connectionInstanceId = opts.connectionInstanceId;
    this.terminalScopeId = opts.terminalScopeId;
    this.epoch = opts.epoch;
    this.timeoutMs = opts.timeoutMs;
    this.execTimeoutMs = opts.execTimeoutMs;
    this.operationResourcePolicy = opts.operationResourcePolicy;
    this.operationResourcePolicySupported = opts.operationResourcePolicySupported;
    this.operationCpuQuotaSupported = opts.operationCpuQuotaSupported;
    this.transactionalFsWriteSupported = opts.transactionalFsWriteSupported;
    this.transactionalFsWriteMachineSupported = opts.transactionalFsWriteMachineSupported;
    this.browserControlHttpSupported = opts.browserControlHttpSupported;
    this.fileFetchSupported = opts.fileFetchSupported;
    this.fileSendSupported = opts.fileSendSupported;
    this.runAsSupported = opts.runAsSupported;
    this.githubGatewayProxySupported = opts.githubGatewayProxySupported;
    this.resolveOperationAdmission = opts.resolveOperationAdmission;
    this.waitingConnectionInstance = opts.waitingConnectionInstance;
    this.adoptBackgroundCommand = opts.adoptBackgroundCommand;
    this.abandonCommand = opts.abandonCommand;
    this.retainInternalJob = opts.retainInternalJob;
    this.settleBackgroundCommand = opts.settleBackgroundCommand;
    this.captureBackgroundCommandOutput = opts.captureBackgroundCommandOutput;
    this.environment = opts.environment;
    this.transientExecEnvironment = opts.transientExecEnvironment;
    this.onOp = opts.onOp;
    this.opStream = opts.opStream;
  }

  private controlRpc(): ControlRpc {
    if (!this.controlRpcMemo) {
      this.controlRpcMemo = this.controlRpcFactory();
    }
    return this.controlRpcMemo;
  }

  private bind(agentId: string): SelfhostedSession {
    return new SelfhostedSession({
      workspaceId: this.workspaceId,
      ...(this.controlWorkspaceId !== undefined
        ? { controlWorkspaceId: this.controlWorkspaceId }
        : {}),
      agentId,
      connectionInstanceId: this.requireConnectionInstanceId(),
      controlRpc: this.controlRpc(),
      relay: this.relay,
      workspaceRoot: this.workspaceRoot,
      ...(this.terminalScopeId !== undefined ? { terminalScopeId: this.terminalScopeId } : {}),
      ...(this.epoch !== undefined ? { epoch: this.epoch } : {}),
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      ...(this.execTimeoutMs !== undefined ? { execTimeoutMs: this.execTimeoutMs } : {}),
      ...(this.operationResourcePolicy !== undefined
        ? { operationResourcePolicy: this.operationResourcePolicy }
        : {}),
      ...(this.operationResourcePolicySupported !== undefined
        ? {
            operationResourcePolicySupported: this.operationResourcePolicySupported,
          }
        : {}),
      ...(this.operationCpuQuotaSupported !== undefined
        ? { operationCpuQuotaSupported: this.operationCpuQuotaSupported }
        : {}),
      transactionalFsWriteSupported: this.transactionalFsWriteSupported === true,
      transactionalFsWriteMachineSupported: this.transactionalFsWriteMachineSupported === true,
      browserControlHttpSupported: this.browserControlHttpSupported === true,
      fileFetchSupported: this.fileFetchSupported === true,
      fileSendSupported: this.fileSendSupported === true,
      runAsSupported: this.runAsSupported === true,
      githubGatewayProxySupported: this.githubGatewayProxySupported === true,
      ...(this.resolveOperationAdmission !== undefined
        ? { resolveOperationAdmission: this.resolveOperationAdmission }
        : {}),
      ...(this.waitingConnectionInstance !== undefined
        ? { waitingConnectionInstance: this.waitingConnectionInstance }
        : {}),
      ...(this.adoptBackgroundCommand !== undefined
        ? { adoptBackgroundCommand: this.adoptBackgroundCommand }
        : {}),
      ...(this.abandonCommand !== undefined ? { abandonCommand: this.abandonCommand } : {}),
      ...(this.retainInternalJob !== undefined
        ? { retainInternalJob: this.retainInternalJob }
        : {}),
      ...(this.settleBackgroundCommand !== undefined
        ? { settleBackgroundCommand: this.settleBackgroundCommand }
        : {}),
      ...(this.captureBackgroundCommandOutput
        ? { captureBackgroundCommandOutput: this.captureBackgroundCommandOutput }
        : {}),
      ...(this.environment !== undefined ? { environment: this.environment } : {}),
      ...(this.transientExecEnvironment !== undefined
        ? { transientExecEnvironment: this.transientExecEnvironment }
        : {}),
      ...(this.onOp !== undefined ? { onOp: this.onOp } : {}),
      ...(this.opStream !== undefined ? { opStream: this.opStream } : {}),
    });
  }

  /** Bind a session to the live agent subject. There is no box to provision. */
  async create(_manifest?: unknown, _options?: unknown): Promise<SelfhostedSession> {
    const agentId = this.requireAgentId();
    return this.bind(agentId);
  }

  /** Resume = re-address the subject. Identical to create — no provider state. */
  async resume(
    state: SelfhostedSessionState | Record<string, unknown>,
    _options?: unknown,
  ): Promise<SelfhostedSession> {
    const agentId = readAgentId(state) ?? this.requireAgentId();
    return this.bind(agentId);
  }

  /** Serialize a live session's state → `{agentId}` ONLY. */
  async serializeSessionState(
    state: SelfhostedSessionState | { agentId?: string } | unknown,
  ): Promise<SelfhostedSessionState> {
    const agentId = readAgentId(state) ?? this.requireAgentId();
    return { agentId };
  }

  /** Deserialize `{agentId}` from the persisted envelope. */
  async deserializeSessionState(state: Record<string, unknown>): Promise<SelfhostedSessionState> {
    const agentId = readAgentId(state) ?? this.requireAgentId();
    return { agentId };
  }

  /** selfhosted is NOT persistable — there is no owned session state to preserve
   *  (the machine is the persistence). The lease never snapshots it. */
  async canPersistOwnedSessionState(): Promise<boolean> {
    return false;
  }

  private requireAgentId(): string {
    if (!this.defaultAgentId) {
      throw new Error(
        "selfhosted sandbox client: no agentId bound (create()/resume() need a session state carrying agentId)",
      );
    }
    return this.defaultAgentId;
  }

  private requireConnectionInstanceId(): string {
    if (!this.connectionInstanceId) {
      throw new Error(
        "selfhosted sandbox client: no connectionInstanceId bound (live create()/resume() requires an exact claimed daemon instance)",
      );
    }
    return this.connectionInstanceId;
  }
}

/**
 * The dependency shape `buildSelfhostedBackendSession` needs to bind a live
 * selfhosted session to a target machine. A structural superset of the fields the
 * routing resolver (backend-resolver.ts) reads off its deps + pointer, and the
 * fields the WORKER turn's machine-primary establish branch threads in — so a
 * SINGLE build shape is shared by both (never two divergent constructions of the
 * same SelfhostedSandboxClient/resume pair).
 */
export interface SelfhostedSessionBuild {
  /** Authorization/session workspace. */
  workspaceId: string;
  /** Physical machine-origin workspace used in agent and relay routes. */
  controlWorkspaceId?: string;
  /** The enrollment id == the agent id the exact process subject addresses. */
  agentId: string;
  /** Exact daemon instance holding the enrollment's live connection lease. */
  connectionInstanceId: string;
  /** The relay-URL shape for stream endpoints. */
  relay: SelfhostedRelayConfig;
  /** Stable terminal identity; normally the durable Opengeni session id. */
  terminalScopeId?: string;
  /** Lazily build the live ControlRpc (the request-scoped NATS connection). */
  controlRpcFactory: () => ControlRpc;
  /** Exact effective host-native root for this session. */
  workspaceRoot: string;
  /** The lease/active epoch the session is fenced under (echoed on every op). */
  epoch: number;
  /** The run's declared sandbox environment → the session manifest.environment
   *  (env-parity; see SelfhostedSessionDeps.environment). */
  environment?: Record<string, string>;
  /** Attempt-local child-process values; see SelfhostedSessionDeps. */
  transientExecEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
  /** The control-op timeout (ping/fs/desktop/pty). Absent ⇒ the 30s default. */
  timeoutMs?: number;
  /** The exec process deadline, distinct from `timeoutMs`. 0 = none; absence
   *  preserves the historical control-timeout value fallback for embedding callers. */
  execTimeoutMs?: number;
  /** Per-enrollment optional command policy resolved from the same database
   * snapshot as the exact connection identity. */
  operationResourcePolicy?: SelfhostedOperationResourcePolicy;
  /** Exact live runner capability paired with that snapshot. */
  operationResourcePolicySupported?: boolean;
  /** Exact live CPU enforcement capability paired with the initial snapshot. */
  operationCpuQuotaSupported?: boolean;
  transactionalFsWriteSupported?: boolean;
  transactionalFsWriteMachineSupported?: boolean;
  /** Exact live runner capability for in-process controller requests. */
  browserControlHttpSupported?: boolean;
  fileFetchSupported?: boolean;
  fileSendSupported?: boolean;
  /** Exact live runner capability for per-request run-as. */
  runAsSupported?: boolean;
  /** Exact live runner capability for the per-command GitHub gateway proxy. */
  githubGatewayProxySupported?: boolean;
  /** Live last-boundary operation admission resolver; see SelfhostedSessionDeps. */
  resolveOperationAdmission?: () => Promise<SelfhostedOperationAdmission | null>;
  /** The shared check of a request that still waits; see SelfhostedSessionDeps. */
  waitingConnectionInstance?: SelfhostedSessionDeps["waitingConnectionInstance"];
  adoptBackgroundCommand?: SelfhostedSessionDeps["adoptBackgroundCommand"];
  abandonCommand?: SelfhostedSessionDeps["abandonCommand"];
  retainInternalJob?: SelfhostedSessionDeps["retainInternalJob"];
  settleBackgroundCommand?: SelfhostedSessionDeps["settleBackgroundCommand"];
  captureBackgroundCommandOutput?: SelfhostedSessionDeps["captureBackgroundCommandOutput"];
  /** The per-op observer (out-of-band telemetry). Absent ⇒ no-op. */
  onOp?: SelfhostedOpObserver;
  /** The op-stream exec transport (present when the runner advertises it and the
   *  server flag is on). Required for every Connected Machine exec command. */
  opStream?: SelfhostedOpStreamDeps;
}

/**
 * Build a live selfhosted session bound to a target machine: construct a request-
 * scoped `SelfhostedSandboxClient` (fenced under `epoch`, carrying the run's env +
 * working dir) and `resume()` it (= re-address the live subject — no provider box
 * is created). Returns BOTH the client (the OWNED-sandbox client the turn injects,
 * whose `serializeSessionState` round-trips `{agentId}`) and the live session.
 *
 * Shared by:
 *   - the routing resolver (backend-resolver.ts) — a swap target, where only the
 *     session is needed; and
 *   - the worker turn's machine-primary establish branch — where the client is the
 *     owned-sandbox client AND the session is the pinned routing default.
 * Factoring it here keeps the two builds identical (no divergence in the fence
 * epoch, env threading, or working-dir base).
 */
export async function buildSelfhostedBackendSession(
  deps: SelfhostedSessionBuild,
): Promise<{ client: SelfhostedSandboxClient; session: SelfhostedSession }> {
  const client = new SelfhostedSandboxClient({
    workspaceId: deps.workspaceId,
    ...(deps.controlWorkspaceId !== undefined
      ? { controlWorkspaceId: deps.controlWorkspaceId }
      : {}),
    relay: deps.relay,
    controlRpcFactory: deps.controlRpcFactory,
    workspaceRoot: deps.workspaceRoot,
    agentId: deps.agentId,
    connectionInstanceId: deps.connectionInstanceId,
    epoch: deps.epoch,
    ...(deps.terminalScopeId !== undefined ? { terminalScopeId: deps.terminalScopeId } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.execTimeoutMs !== undefined ? { execTimeoutMs: deps.execTimeoutMs } : {}),
    ...(deps.operationResourcePolicy !== undefined
      ? { operationResourcePolicy: deps.operationResourcePolicy }
      : {}),
    ...(deps.operationResourcePolicySupported !== undefined
      ? {
          operationResourcePolicySupported: deps.operationResourcePolicySupported,
        }
      : {}),
    ...(deps.operationCpuQuotaSupported !== undefined
      ? { operationCpuQuotaSupported: deps.operationCpuQuotaSupported }
      : {}),
    transactionalFsWriteSupported: deps.transactionalFsWriteSupported === true,
    transactionalFsWriteMachineSupported: deps.transactionalFsWriteMachineSupported === true,
    browserControlHttpSupported: deps.browserControlHttpSupported === true,
    fileFetchSupported: deps.fileFetchSupported === true,
    fileSendSupported: deps.fileSendSupported === true,
    runAsSupported: deps.runAsSupported === true,
    githubGatewayProxySupported: deps.githubGatewayProxySupported === true,
    ...(deps.resolveOperationAdmission !== undefined
      ? { resolveOperationAdmission: deps.resolveOperationAdmission }
      : {}),
    ...(deps.waitingConnectionInstance !== undefined
      ? { waitingConnectionInstance: deps.waitingConnectionInstance }
      : {}),
    ...(deps.adoptBackgroundCommand !== undefined
      ? { adoptBackgroundCommand: deps.adoptBackgroundCommand }
      : {}),
    ...(deps.abandonCommand !== undefined ? { abandonCommand: deps.abandonCommand } : {}),
    ...(deps.retainInternalJob !== undefined ? { retainInternalJob: deps.retainInternalJob } : {}),
    ...(deps.settleBackgroundCommand !== undefined
      ? { settleBackgroundCommand: deps.settleBackgroundCommand }
      : {}),
    ...(deps.captureBackgroundCommandOutput
      ? { captureBackgroundCommandOutput: deps.captureBackgroundCommandOutput }
      : {}),
    ...(deps.onOp !== undefined ? { onOp: deps.onOp } : {}),
    ...(deps.environment !== undefined ? { environment: deps.environment } : {}),
    ...(deps.transientExecEnvironment !== undefined
      ? { transientExecEnvironment: deps.transientExecEnvironment }
      : {}),
    ...(deps.opStream !== undefined ? { opStream: deps.opStream } : {}),
  });
  const session = await client.resume({ agentId: deps.agentId });
  return { client, session };
}

function readAgentId(state: unknown): string | undefined {
  if (state && typeof state === "object") {
    const candidate =
      (state as { agentId?: unknown }).agentId ??
      (state as { providerState?: { agentId?: unknown } }).providerState?.agentId;
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate;
    }
  }
  return undefined;
}
