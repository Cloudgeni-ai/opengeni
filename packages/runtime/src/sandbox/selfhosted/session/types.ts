import type { RemoteOperationObservation } from "../../op-correlation";
import type { BoundedOutput } from "../../output-truncation";
import type { ControlRpc } from "../control-rpc";
import type { SelfhostedOpObserver } from "../op-observer";
import type {
  OpStreamBoundedOutput,
  OpStreamJournal,
  OpStreamOutputFrame,
  OpStreamOutputReceipt,
} from "../op-stream/types";
import type { OpStreamTransport } from "../op-transport";
import type { SelfhostedRetryClock } from "../retry-policy";

/** The structural Editor surface the SDK's filesystem capability consumes (the
 *  three apply_patch operations). Mirrors `@openai/agents-core`'s `Editor`. */
export interface SelfhostedEditor {
  createFile(
    operation: { path: string; diff: string },
    context?: unknown,
  ): Promise<{ output?: string } | void>;
  updateFile(
    operation: { path: string; diff: string; moveTo?: string },
    context?: unknown,
  ): Promise<{ output?: string } | void>;
  deleteFile(operation: { path: string }, context?: unknown): Promise<{ output?: string } | void>;
}

/** The relay-URL shape config the session needs to build a stream endpoint. M8b
 *  wires the real relay deployment behind THIS seam so `buildStreamUrl` works
 *  unchanged behind `resolveExposedPort`. */
export interface SelfhostedRelayConfig {
  /** The relay edge host (no scheme), e.g. "relay.opengeni.ai". */
  host: string;
  /** The relay port. Defaults to 443 (the relay terminates TLS). */
  port?: number;
  /** Whether the relay endpoint is TLS (wss/https). Defaults true. */
  tls?: boolean;
  /** The relay's stream-dial path (the `opengeni-relay` wss route). Defaults to
   *  "/stream" — the route the relay listens on (M8b). */
  path?: string;
}

/** The relay's default wss dial path (the `opengeni-relay` server route). */
export const SELFHOSTED_RELAY_STREAM_PATH = "/stream";

/**
 * The op-stream injection (op-stream protocol v1.1 — see op-stream.ts). PRESENT
 * = the streaming exec transport is enabled for this session (the worker
 * injects it only when the runner advertised `Capabilities.op_stream` AND the
 * server flag is on — the leaf carries no flag logic). ABSENT = the legacy
 * monolithic exec, byte-identical to before. The timing knobs exist for tests.
 */
export interface SelfhostedOpStreamDeps {
  transport: OpStreamTransport;
  /** The durable-resume journal (attach generation + settled-frontier persist).
   *  Absent (tests, non-activity callers) ⇒ generation "1", no persistence. */
  journal?: OpStreamJournal;
  windowBytes?: number;
  ackIntervalMs?: number;
  silenceTimeoutMs?: number;
  reconnectHoldMs?: number;
  /** How long a command's start may go unanswered (op-stream.ts
   *  `OP_START_UNANSWERED_MS`). */
  startUnansweredMs?: number;
  /** The live runner serves `OpRelease` (Hello `capabilities.op_release`;
   * every compute agent does): stored output is released in one answered
   * exchange instead of a final ACK. */
  outputReleaseSupported?: boolean;
  /** The enrollment's connection generation, from the same snapshot as the
   * connection instance; sent in every OpStart. */
  connectionGeneration?: string;
}

export interface SelfhostedOperationResourcePolicy {
  memoryMaxBytes?: number | null;
  memoryHighBytes?: number | null;
  cpuMaxMillicores?: number | null;
}

export interface SelfhostedBackgroundCommandAdoption {
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
  command: string;
  /** The exec already failed because the machine stopped answering. Record it
   * with a stop request instead of as a running background command. */
  abandoned?: boolean;
}

/** Exact command-admission snapshot. A worker resolves this immediately before
 * every exec admission; retries and already-started operations retain it. */
export interface SelfhostedOperationAdmission {
  transactionalFsWriteSupported?: boolean;
  transactionalFsWriteMachineSupported?: boolean;
  /** The live runner serves in-process browser/computer controller requests. */
  browserControlHttpSupported?: boolean;
  fileFetchSupported?: boolean;
  fileSendSupported?: boolean;
  /** The live runner honors per-request `runAs` (Hello `capabilities.run_as`). */
  runAsSupported?: boolean;
  /** The live runner runs a per-command GitHub gateway proxy on request (Hello
   * `capabilities.github_gateway_proxy`). */
  githubGatewayProxySupported?: boolean;
  /** Workspace segment of the physical agent/relay route. Personal machines may
   * originate in a different same-organization workspace than the session. */
  workspaceId?: string;
  connectionInstanceId: string;
  /** Effective absolute workspace root for this exact live connection and
   * session configuration. A reconnect that changes it cannot continue inside
   * the current turn attempt. */
  workspaceRoot: string;
  opStream?: SelfhostedOpStreamDeps;
  operationResourcePolicy: {
    memoryMaxBytes: number | null;
    memoryHighBytes: number | null;
    cpuMaxMillicores: number | null;
    /** Optimistic-control revision identifies the coherent admission truth; it
     * is not itself an enforcement setting. */
    revision: number;
  };
  operationResourcePolicySupported: boolean;
  operationCpuQuotaSupported: boolean;
}

export interface SelfhostedSessionDeps {
  /** Exact live daemon capability; absent preserves legacy small-file writes. */
  transactionalFsWriteSupported?: boolean;
  /** The exact live daemon also accepts machine-addressed (epoch-zero) uploads. */
  transactionalFsWriteMachineSupported?: boolean;
  /** Exact live daemon capability; absent keeps controller requests on the
   * command transport. */
  browserControlHttpSupported?: boolean;
  fileFetchSupported?: boolean;
  fileSendSupported?: boolean;
  /** Exact live daemon capability; absent means a `runAs` is never sent (reads
   * and commands run as the agent's account, writes refuse it). */
  runAsSupported?: boolean;
  /** Exact live daemon capability; absent means `github_gateway` is never sent
   * and the command's gh uses the machine's own login, as before. */
  githubGatewayProxySupported?: boolean;
  /** gh must act as the person whenever a command carries their Your GitHub,
   * whatever the runner offers (a one-off `run_on`, where nothing told the
   * agent gh uses the machine's login there): a runner without the proxy gets
   * gh blocked instead. */
  githubGatewayRequired?: boolean;
  /** Authorization/session workspace. */
  workspaceId: string;
  /** Physical control-plane workspace. Defaults to workspaceId for legacy and
   * workspace-owned routes. */
  controlWorkspaceId?: string;
  agentId: string;
  /** Exact live daemon process claimed for this enrollment. */
  connectionInstanceId: string;
  controlRpc: ControlRpc;
  relay: SelfhostedRelayConfig;
  /** Effective absolute host-native workspace root. This is the persisted Hello
   * root, optionally resolved with the session's configured relative cwd. */
  workspaceRoot: string;
  /** Stable identity for the session's interactive terminal. Repeated stream
   *  capability mints carrying this value reattach the existing PTY/channel
   *  instead of spawning a replacement shell. Omitted preserves explicit
   *  create-new semantics for non-viewer callers. */
  terminalScopeId?: string;
  /** Op-stream exec transport (present = enabled; see SelfhostedOpStreamDeps). */
  opStream?: SelfhostedOpStreamDeps;
  /** The lease/active epoch this session is fenced under (echoed on every
   *  ControlRequest so the agent can reject a stale op with ERROR_CODE_FENCED).
   *  Defaults to 0 for machine-addressed operations, which retain the exact
   *  connection fence but have no session route epoch. */
  epoch?: number;
  /** The CONTROL-op timeout (ping/fs/desktop/pty and op-stream control RPCs). The
   *  agent's own control liveness must stay responsive, so this is short (the 30s
   *  default). Override for tests or per-deployment tuning. */
  timeoutMs?: number;
  /**
   * The EXEC process deadline — distinct from `timeoutMs`. A real command
   * (compile, test run, install) routinely outlives the short control timeout, so
   * a positive value asks the agent to kill the child at that wall; 0 means no
   * duration deadline over op-stream. Omitted preserves the `timeoutMs` value
   * fallback for older embedding callers; production settings always thread this
   * field explicitly.
   */
  execTimeoutMs?: number;
  /** Optional per-connection command memory policy. Missing/null values are
   * unrestricted. The runner's local and ancestor policy may only tighten it. */
  operationResourcePolicy?: SelfhostedOperationResourcePolicy;
  /** Exact live Hello capability paired with this connection snapshot. */
  operationResourcePolicySupported?: boolean;
  /** Exact live CPU enforcement capability paired with the same snapshot. */
  operationCpuQuotaSupported?: boolean;
  /** Re-read immediately before every provider operation. It must return
   * connection identity, effective workspace root, policy revision,
   * capabilities, op-stream state, and any caller-owned live authority from one
   * authoritative snapshot. */
  resolveOperationAdmission?: (options?: {
    noWake?: boolean;
  }) => Promise<SelfhostedOperationAdmission | null>;
  /** The connection instance the agent is live on now, or null when that is
   * unknown (no live connection). Asked after a request fails, and while one
   * waits, to tell an agent connection that was replaced (a new instance) from
   * one briefly unreachable.
   * Without it, the instance resolveOperationAdmission reports is used. */
  liveConnectionInstance?: () => Promise<string | null>;
  /** The same answer for a request that still waits for its reply, asked every
   * second. It may share one read among all requests waiting on the machine,
   * but only a read that starts after it was asked.
   * Without it, liveConnectionInstance is asked. */
  waitingConnectionInstance?: () => Promise<string | null>;
  /** Durable session ownership transfer for model-facing exec that outlives its
   * bounded wait. Omitted for direct/Channel-A callers, which remain terminal. */
  adoptBackgroundCommand?: (
    input: SelfhostedBackgroundCommandAdoption,
  ) => Promise<{ commandId: string }>;
  /** Record, with a stop request bound to its exact connection, a command this
   * caller already reported as failed without terminal proof. The session's command ledger then stops or settles
   * it, and the caller does not wait for a machine that may never answer.
   * For callers without a turn (direct requests); without it, a turn records
   * the command through adoptBackgroundCommand. */
  abandonCommand?: (
    input: Omit<SelfhostedBackgroundCommandAdoption, "abandoned">,
  ) => Promise<{ commandId: string }>;
  /** Durable custody of an internal job the platform runs for itself (a
   * workspace file transfer job, see {@link SelfhostedSession.execRetainedJob})
   * once its launch yields, or, with `abandoned`, once its machine stopped
   * answering. Never a model-visible session background command: its record
   * has a purpose, and the reconciler settles it without events or wakes.
   * Without it, an internal job cannot start on this machine. */
  retainInternalJob?: (
    input: SelfhostedBackgroundCommandAdoption & { purpose: "workspace_transfer" },
  ) => Promise<{ commandId: string }>;
  captureBackgroundCommandOutput?: (
    commandId: string,
    frames: OpStreamOutputFrame[],
  ) => Promise<void>;
  /** Best-effort fast settlement for the race where an adopted op exits while
   * the adoption transaction is committing. The reconciler remains authority. */
  settleBackgroundCommand?: (input: {
    commandId: string;
    controlWorkspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    opId: string;
    outcome: "exited" | "lost";
    exitCode: number | null;
    reason: string;
    failure?: import("@opengeni/contracts").SessionCommandFailure;
    backgroundChildrenStopped?: boolean;
    outputReceipt?: OpStreamOutputReceipt;
  }) => void | Promise<void>;
  /** The clock the bounded control-op retry loop drives (sleep + jitter). Injected
   *  so tests are deterministic; defaults to a real timer + `Math.random()`. */
  retryClock?: SelfhostedRetryClock;
  /** A fire-and-forget observer invoked once per completed control op (out-of-band
   *  telemetry — metrics + `machine.*` events). The worker/api wire it to the sinks;
   *  the leaf only invokes it (guarded so it can never break an op). Omitted ⇒ no-op. */
  onOp?: SelfhostedOpObserver;
  /**
   * The run's declared sandbox environment — the SAME `Record<string,string>` the
   * worker turn passes to `runtime.buildAgent`'s `sandboxEnvironment` (and that the
   * agent's TARGET manifest, `buildManifest`, carries). The SDK injects this
   * selfhosted session NON-OWNED and applies the agent's manifest as a provided-
   * session delta. `state.manifest`'s `environment` equals the turn's environment
   * so the agent's manifest describes this session; the SDK no longer refuses a
   * run over an environment difference (Opengeni's agents-core patch keeps the
   * live session's). The
   * selfhosted exec routes over NATS and does NOT consume this env (the machine
   * owns its own shell and credentials). The manifest carries the full env only
   * for that parity. Omitted → `{}` (the negotiation-only / test path, which
   * never applies a turn manifest).
   */
  environment?: Record<string, string>;
  /**
   * Attempt-local values projected onto each newly launched child process.
   * They are deliberately absent from `state`, the manifest, serialized session
   * envelopes, argv, and the machine filesystem. The callback is reread for
   * every exec so worker-side bearer renewal is visible without reconnecting.
   */
  transientExecEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>;
}

/** A live reconnect changed the effective host root after this session was
 * bound. No filesystem operation is dispatched under stale path authority. */
export class SelfhostedWorkspaceRootChangedError extends Error {
  readonly name = "SelfhostedWorkspaceRootChangedError";
  readonly retryable = true;

  constructor(
    public readonly expectedWorkspaceRoot: string,
    public readonly actualWorkspaceRoot: string,
  ) {
    super(
      `Connected Machine workspace root changed from "${expectedWorkspaceRoot}" to "${actualWorkspaceRoot}"; continue in a fresh turn attempt`,
    );
  }
}

/** The Channel-A `exec` result shape (a structural superset of the SDK's). */
export interface SelfhostedExecResult {
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** True when the agent killed the child at the exec deadline. Additive to the
   *  Channel-A superset (consumers that don't read it are unaffected); `exec()`
   *  places the deadline hint on stderr so Channel-A stdout stays byte-exact. */
  timedOut?: boolean;
  /** Present only for a model-facing command durably transferred to its session. */
  backgroundCommandId?: string;
  backgroundOpId?: string;
  /** Native cleanup evidence; never injected into structured stdout/stderr. */
  backgroundChildrenStopped?: boolean;
  /** gh was blocked for this command: it carried the person's Your GitHub,
   *  but the runner has no gh proxy to act as them. */
  ghWithoutProxy?: boolean;
  /** Set only for a caller that asked for a bounded output, instead of
   *  `output`, `stdout` and `stderr`, which are then empty. */
  boundedOutput?: OpStreamBoundedOutput;
}

/** The `exec` args the structural surface accepts (mirrors ChannelAExecArgs). */
export interface SelfhostedExecArgs {
  cmd: string;
  workdir?: string | undefined;
  shell?: string | undefined;
  login?: boolean | undefined;
  tty?: boolean | undefined;
  yieldTimeMs?: number | undefined;
  maxOutputTokens?: number | undefined;
  runAs?: string | undefined;
}

/**
 * The persistable session state. For selfhosted this is `{agentId}` ONLY — there
 * is NO provider box id, no snapshot, no manifest. Resume re-addresses the live
 * subject; the machine itself is the persistence (`persistable:false`).
 */
export interface SelfhostedSessionState {
  agentId: string;
}

/** Output observed for a foreground command an earlier attempt left running,
 *  and the last frame sequence kept per stream. */
export type RetainedOpStreamOutput = {
  /** Whole, unless the call shows a shortened output (`maxOutputTokens`). */
  stdout: BoundedOutput;
  stderr: BoundedOutput;
  maxOutputTokens?: number | undefined;
  applied: { stdout: bigint; stderr: bigint };
  completed?: RemoteOperationObservation;
};

/** Who takes custody of an exec that outlives its bounded wait: nobody (it
 * runs to its end), the session's visible command ledger, or the platform's
 * internal job custody. */
export type SelfhostedExecCustody = "terminal" | "session" | "internal";
