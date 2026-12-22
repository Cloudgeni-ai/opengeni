// `SelfhostedSession` + `SelfhostedSandboxClient` — the NATS-backed structural
// sandbox surface for the `selfhosted` backend (bring-your-own-compute).
//
// The insight: every existing seam (Channel-A exec/fs/git, the
// viewer's `resolveExposedPort`) consumes a provider session
// STRUCTURALLY — `session.exec ?? session.execCommand`, `session.readFile`,
// `session.resolveExposedPort`, `session.serializeSessionState`. If the
// selfhosted client's `create()`/`resume()` return a session presenting that
// EXACT surface — but backed by `ControlRpc` (request/reply to the agent over
// the exact claimed process subject, encoded via `@opengeni/agent-proto`) instead of a
// provider SDK — then those seams work UNCHANGED. The agent IS the box.
//
// The session depends ONLY on `ControlRpc` + `{workspaceId, agentId}` (+ the
// relay config for the stream-URL SHAPE). It knows nothing about NATS directly
// (the M3/M4 seam). `serializeSessionState`/`deserializeSessionState` round-trip
// `{agentId}` ONLY — resume = re-address the live subject, NO provider state.

import {
  ControlRequest,
  ControlResponse,
  ErrorCode,
  FsEntryKind,
  OpLostReason,
  OpState,
  StreamKind,
  type BrowserControlEnsureRequest,
  type BrowserControlEnsureResponse,
  type BrowserFramesOpenRequest,
  type ComputerFramesOpenRequest,
  type ExecRequest,
  type ExecResponse,
  type OperationResourcePolicy,
  type OpStatus,
  type StreamChannel,
} from "@opengeni/agent-proto";
import { DESKTOP_STREAM_PORT, CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE } from "@opengeni/contracts";
import {
  SELFHOSTED_FILE_CHUNK_BYTES,
  fileContentDigest,
  transferEditorFile,
} from "./file-transfer";
// `Manifest` from the ALLOWED sandbox-leaf entrypoint (`@openai/agents/sandbox`
// re-exports `@openai/agents-core/sandbox`, which exports the Manifest class) —
// NOT the agent-loop `@openai/agents` root the sandbox leaf forbids. The live
// `state.manifest` slice the @openai/agents SDK reads per turn must be a real
// Manifest (see the `state` field below); selfhosted exec routes over NATS and
// does not use the manifest, but the SDK requires it present + well-formed.
import { Manifest } from "@openai/agents/sandbox";
import { formatExecResponse } from "@openai/agents-core/sandbox/internal";
import { truncateOutput } from "../output-truncation";
import type { ExposedPortEndpoint } from "../stream-port";
import {
  BROWSER_CONTROL_HTTP_REPLY_GRACE_MS,
  type BrowserControlHttpCall,
  type BrowserControlHttpOutcome,
} from "../browser-control-http";
import {
  AGENT_UNRESPONSIVE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY,
  AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY,
  agentErrorToControlError,
  commandOutcomeUnknownAfterReplacementAgentError,
  connectionReplacedAgentError,
  drainingExhaustedError,
  execDeadlineHint,
  SelfhostedControlError,
  START_CONFIRMED_DETAIL_KEY,
  subjectFor,
  timeoutAgentError,
  type ControlRpc,
  type UnresponsiveAgentRecovery,
} from "./control-rpc";
import {
  decideSelfhostedRetry,
  defaultSelfhostedRetryClock,
  type SelfhostedRetryClock,
} from "./retry-policy";
import type { SelfhostedOpObservation, SelfhostedOpObserver } from "./op-observer";
import { selfhostedFaultClass } from "./fault-rendering";
import {
  nextDurableOpId,
  notifyRemoteOperationTransportSelected,
  notifyDurableOpOwnershipTransferStarted,
  notifyDurableOpOwnershipTransferFailed,
  notifyDurableOpOwnershipTransferred,
  notifyRemoteOperationNotDispatched,
  type RemoteOperationControl,
  type RemoteOperationObservation,
} from "../op-correlation";
import {
  isOpTombstone,
  isReleasedOpError,
  OpStreamExecClient,
  OpTombstonedError,
  runnerFailureToControlError,
  type OpStreamJournal,
  type OpStreamOutputFrame,
  type OpStreamOutputReceipt,
} from "./op-stream";
import { OpStreamUnavailableError, type OpStreamTransport } from "./op-transport";
import {
  connectedMachineWorkspaceRootsEqual,
  isConnectedMachineAbsolutePath,
  isWindowsConnectedMachinePath,
  relativeConnectedMachinePath,
  resolveConnectedMachinePath,
} from "./workspace-path";
import type { ShellDialect } from "@opengeni/vaults";
import {
  carryHasReferences,
  profileEnvironmentOf,
  secretExecCarryFor,
  secretExecEnvironment,
  secretScopeDirectory,
  shellDialectFor,
  spliceCarry,
} from "../secret-delivery";
import { errorMessage } from "@opengeni/contracts/values";
import { mergeGitConfigEnvironment } from "../git-config-environment";
import { GH_WITHOUT_PROXY_ENVIRONMENT, takeGitHubGatewayRequest } from "./github-gateway";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
// Keep one RPC reply comfortably below the agent's negotiated 1 MiB payload
// ceiling. `fsRead` is ranged, so larger logical reads are assembled here.
const SELFHOSTED_FS_READ_CHUNK_BYTES = 512 * 1024;
const SELFHOSTED_PLACEMENT_PRIVATE_PREFIX = "/tmp/opengeni-private/";
const SELFHOSTED_PLACEMENT_PRIVATE_MAX_BYTES = 128 * 1024;
// Private files (secretfile values up to the vault's 256 KiB file limit) stay
// well below the 1 MiB RPC payload ceiling.
const SELFHOSTED_PLACEMENT_PRIVATE_FILE_MAX_BYTES = 512 * 1024;

/** Windows PowerShell ships with every supported Windows release; `pwsh` may not. */
const WINDOWS_EXEC_COMMAND_SHELL = "powershell.exe";

/**
 * Builds the exact argv for an explicitly selected shell.
 *
 * The self-hosted wire already supports direct argv (`ExecRequest.shell=false`),
 * which is the compatibility-safe way to honor the SDK shell tool's `shell` and
 * `login` arguments: every enrolled agent version understands this shape. Sending
 * `{ command: [cmd], shell: true }` instead delegates shell selection to the
 * machine's ambient `$SHELL`/`ComSpec` and silently discards the caller's choice.
 *
 * `login` maps to profile/login semantics where the shell family exposes them.
 * Windows `cmd.exe` has no login-shell mode. PowerShell profile loading is the
 * closest equivalent, so non-login calls use `-NoProfile` while login calls do
 * not. Other shells use the common POSIX `-l -c` / `-c` contract.
 */
function explicitShellArgv(shell: string, command: string, login: boolean): string[] {
  const leaf = shell.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase() ?? "";
  if (leaf === "cmd" || leaf === "cmd.exe") {
    return [shell, "/D", "/S", "/C", command];
  }
  if (
    leaf === "powershell" ||
    leaf === "powershell.exe" ||
    leaf === "pwsh" ||
    leaf === "pwsh.exe"
  ) {
    return [
      shell,
      "-NoLogo",
      ...(!login ? ["-NoProfile"] : []),
      "-NonInteractive",
      "-Command",
      command,
    ];
  }
  return [shell, ...(login ? ["-l"] : []), "-c", command];
}

// ── The agent-turn provided-session contract (@openai/agents-core) ──────────
// When the routing proxy resolves a selfhosted ACTIVE backend, the @openai/agents
// agent loop binds its filesystem/shell/skills capabilities to THIS session and
// calls a richer method set than the Channel-A structural surface: `createEditor`
// + `viewImage` (filesystem), `execCommand` + `supportsPty` (shell), `pathExists`
// + `listDir` + `materializeEntry` + `readFile` (skills). The session must present
// all of them or the turn crashes (e.g. "Filesystem sandbox sessions must provide
// createEditor()"). These run over the SAME NATS exec/fs primitives; the machine
// owns its filesystem so source materialization is a no-op.

/** The V4A-diff applier the SDK's apply_patch editor uses. The leaf cannot import
 *  `@openai/agents`'s `applyDiff` (the agent-loop root the leaf forbids), so the
 *  agent side (`packages/runtime/src/agent/capabilities.ts`, which DOES import that root)
 *  injects it via `setSelfhostedApplyDiff` at module load. Until injected,
 *  `createEditor()` surfaces a clear error rather than a silent wrong-edit. */
export type SelfhostedApplyDiff = (
  input: string,
  diff: string,
  mode?: "default" | "create",
) => string;
let injectedApplyDiff: SelfhostedApplyDiff | undefined;

/** Register the SDK's `applyDiff` so `SelfhostedSession.createEditor()` can apply
 *  V4A diffs over the NATS fs ops. Called once by the runtime barrel. */
export function setSelfhostedApplyDiff(fn: SelfhostedApplyDiff): void {
  injectedApplyDiff = fn;
}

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

/** The image tool-output shape the SDK's view_image tool expects (mirror of
 *  `ToolOutputImage` — not re-exported by `@openai/agents/sandbox`, so structural). */
export interface SelfhostedImageOutput {
  type: "image";
  image: { data: Uint8Array; mediaType: string };
}

/** Default control-op timeout. A transient miss surfaces as `agent_reconnecting`
 *  (the turn pauses + retries); it is NOT a hard failure. */
export const SELFHOSTED_DEFAULT_TIMEOUT_MS = 30_000;
/** Reply grace after an agent-side exec deadline. The child is terminated at
 *  `ExecRequest.timeoutMs`; this outer window lets the typed `timedOut` response
 *  cross NATS before request/reply gives up. */
const SELFHOSTED_EXEC_REPLY_GRACE_MS = 5_000;
/** nats.js ultimately schedules a JS timer; stay inside the signed 32-bit timer
 *  range while also fitting the reply grace. */
const SELFHOSTED_MAX_EXEC_TIMEOUT_MS = 2_147_483_647 - SELFHOSTED_EXEC_REPLY_GRACE_MS;
const SELFHOSTED_BACKGROUND_DEFAULT_YIELD_MS = 10_000;
/**
 * The longest foreground wait before a command continues in the background:
 * the command finish floor (COMMAND_FINISH_FLOOR_MS), so a command that ends
 * within a minute returns its result in the same call, as on a managed
 * sandbox. A Steer still takes effect at once: the turn ends the wait early
 * through `yieldExecCommand`.
 */
export const SELFHOSTED_BACKGROUND_MAX_YIELD_MS = 60_000;

function normalizeOperationResourcePolicy(
  policy: SelfhostedOperationResourcePolicy | undefined,
): OperationResourcePolicy | undefined {
  const memoryMaxBytes = policy?.memoryMaxBytes ?? null;
  const memoryHighBytes = policy?.memoryHighBytes ?? null;
  const cpuMaxMillicores = policy?.cpuMaxMillicores ?? null;
  for (const [name, value] of [
    ["memoryMaxBytes", memoryMaxBytes],
    ["memoryHighBytes", memoryHighBytes],
  ] as const) {
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new Error(`${name} must be a positive safe-integer byte count or null`);
    }
  }
  if (memoryMaxBytes !== null && memoryHighBytes !== null && memoryHighBytes > memoryMaxBytes) {
    throw new Error("memoryHighBytes cannot exceed memoryMaxBytes");
  }
  if (
    cpuMaxMillicores !== null &&
    (!Number.isInteger(cpuMaxMillicores) || cpuMaxMillicores <= 0 || cpuMaxMillicores > 0xffff_ffff)
  ) {
    throw new Error("cpuMaxMillicores must be a positive uint32 value or null");
  }
  if (memoryMaxBytes === null && memoryHighBytes === null && cpuMaxMillicores === null) {
    return undefined;
  }
  return {
    ...(memoryMaxBytes !== null ? { memoryMaxBytes: String(memoryMaxBytes) } : {}),
    ...(memoryHighBytes !== null ? { memoryHighBytes: String(memoryHighBytes) } : {}),
    ...(cpuMaxMillicores !== null ? { cpuMaxMillicores } : {}),
  };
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
   * unknown (no live connection). Asked only after a request fails, to tell
   * an agent connection that was replaced (a new instance) from one briefly
   * unreachable.
   * Without it, the instance resolveOperationAdmission reports is used. */
  liveConnectionInstance?: () => Promise<string | null>;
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
}

/** The user a request-reply op asks to act as ("" when none). */
function requestedRunAs(op: NonNullable<ControlRequest["op"]>): string {
  switch (op.$case) {
    case "fsRead":
      return op.fsRead.runAs;
    case "fsWrite":
      return op.fsWrite.runAs;
    case "fsList":
      return op.fsList.runAs;
    case "fsMkdir":
      return op.fsMkdir.runAs;
    case "fsMove":
      return op.fsMove.runAs;
    case "fsStat":
      return op.fsStat.runAs;
    case "fsRemove":
      return op.fsRemove.runAs;
    case "ptyOpen":
      return op.ptyOpen.runAs;
    case "opStart":
      switch (op.opStart.op?.$case) {
        case "exec":
          return op.opStart.op.exec.runAs;
        case "fsRead":
          return op.opStart.op.fsRead.runAs;
        case "fsWrite":
          return op.opStart.op.fsWrite.runAs;
        default:
          return "";
      }
    default:
      return "";
  }
}

/** Whether an op writes files: a direct write or a transactional upload. */
function writesFiles(op: NonNullable<ControlRequest["op"]>): boolean {
  return op.$case === "fsWrite" || (op.$case === "opStart" && op.opStart.op?.$case === "fsWrite");
}

function runAsUnsupportedError(write: boolean): SelfhostedControlError {
  return new SelfhostedControlError({
    code: ErrorCode.ERROR_CODE_UNSUPPORTED,
    message: write
      ? "Native file writes do not support runAs impersonation; no file was written."
      : "This machine's agent does not support runAs impersonation; the operation was not sent.",
    reason: null,
    retryable: false,
  });
}

/** A request-reply op exactly as the runner of its dispatch admission may
 * receive it. A runner that does not advertise run-as never receives a user (it
 * would ignore the field and act as its own account). Where acting as the
 * runner's own account would be wrong (a write, or a session whose sandbox
 * requires run-as), the op is refused instead. The decision always uses the
 * admission the op is dispatched with, so a reconnect to a runner without
 * run-as between a capability check and dispatch can never drop the user. */
function runAsForRunner(
  op: NonNullable<ControlRequest["op"]>,
  runAsSupported: boolean,
  runAsRequired: boolean,
): NonNullable<ControlRequest["op"]> {
  if (runAsSupported || !requestedRunAs(op)) return op;
  if (runAsRequired || writesFiles(op)) {
    throw runAsUnsupportedError(writesFiles(op));
  }
  switch (op.$case) {
    case "fsRead":
      return { ...op, fsRead: { ...op.fsRead, runAs: "" } };
    case "fsList":
      return { ...op, fsList: { ...op.fsList, runAs: "" } };
    case "fsMkdir":
      return { ...op, fsMkdir: { ...op.fsMkdir, runAs: "" } };
    case "fsMove":
      return { ...op, fsMove: { ...op.fsMove, runAs: "" } };
    case "fsStat":
      return { ...op, fsStat: { ...op.fsStat, runAs: "" } };
    case "fsRemove":
      return { ...op, fsRemove: { ...op.fsRemove, runAs: "" } };
    case "ptyOpen":
      return { ...op, ptyOpen: { ...op.ptyOpen, runAs: "" } };
    case "opStart": {
      const inner = op.opStart.op;
      if (inner?.$case === "exec") {
        return {
          ...op,
          opStart: { ...op.opStart, op: { ...inner, exec: { ...inner.exec, runAs: "" } } },
        };
      }
      if (inner?.$case === "fsRead") {
        return {
          ...op,
          opStart: { ...op.opStart, op: { ...inner, fsRead: { ...inner.fsRead, runAs: "" } } },
        };
      }
      return op;
    }
    default:
      return op;
  }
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
type RetainedOpStreamOutput = {
  stdout: string[];
  stderr: string[];
  applied: { stdout: bigint; stderr: bigint };
  completed?: RemoteOperationObservation;
};

/** Sends operations to a connected machine: which agent answers, what it supports, and whether a call may still start. @internal */
class SelfhostedCalls {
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
  private readonly runAsSupported: boolean;
  /** The runner advertised the per-command GitHub gateway proxy when this session was built. */
  readonly githubGatewayProxySupported: boolean;
  protected readonly githubGatewayRequired: boolean;
  private readonly defaultOpStream: SelfhostedOpStreamDeps | undefined;
  private readonly connectionInstanceId: string;
  private readonly resolveOperationAdmission: SelfhostedSessionDeps["resolveOperationAdmission"];
  private readonly liveConnectionInstance: (() => Promise<string | null>) | undefined;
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

  protected async admitOperation(
    commandPolicy: boolean,
    noWake = false,
  ): Promise<{
    noWake?: boolean;
    transactionalFsWriteSupported: boolean;
    transactionalFsWriteMachineSupported: boolean;
    browserControlHttpSupported: boolean;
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
  }): (() => Promise<boolean>) | undefined {
    const live = this.liveConnectionInstance;
    if (!live) return undefined;
    return async () => {
      const instance = await live().catch(() => null);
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
        ? agentErrorToControlError(res.error, req.requestId)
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

/** Reads, writes and transfers files on the machine. @internal */
class SelfhostedFiles extends SelfhostedCalls {
  /** SDK filesystem capability `view_image`: read the image bytes off the machine
   *  and wrap them in the tool-output image shape (magic-byte sniff + path fallback,
   *  mirroring the SDK's `imageOutputFromBytes`). */
  async viewImage(args: { path: string; runAs?: string }): Promise<SelfhostedImageOutput> {
    const bytes = await this.readFile({
      path: args.path,
      ...(args.runAs ? { runAs: args.runAs } : {}),
    });
    const mediaType = sniffImageMediaType(bytes, args.path);
    if (!mediaType) {
      throw new Error(`selfhosted view_image: unsupported image format for ${args.path}`);
    }
    return {
      type: "image",
      image: { data: new Uint8Array(bytes), mediaType },
    };
  }

  /** SDK skills/filesystem `pathExists`: whether a path exists on the machine. */
  async pathExists(path: string, runAs?: string): Promise<boolean> {
    const { exists } = await this.statFile({ path, ...(runAs ? { runAs } : {}) });
    return exists;
  }

  /** SDK skills `listDir`: list a directory as `{name, path, type}[]`. Like the
   *  other providers, an entry's `path` is absolute when the listed path was and
   *  workspace-relative otherwise, so it can be passed straight back to
   *  `readFile`/`listDir`; the machine reports it relative to the listed
   *  directory, which is only the bare name. */
  async listDir(args: {
    path: string;
    runAs?: string;
  }): Promise<Array<{ name: string; path: string; type: "file" | "dir" | "other" }>> {
    const result = await this.listFiles({
      path: args.path,
      ...(args.runAs ? { runAs: args.runAs } : {}),
    });
    const directory = resolveConnectedMachinePath(this.workspaceRoot, args.path);
    const windows = isWindowsConnectedMachinePath(this.workspaceRoot);
    const base = isConnectedMachineAbsolutePath(args.path)
      ? directory
      : (relativeConnectedMachinePath(this.workspaceRoot, directory) ?? directory);
    // Join literally: a POSIX name may contain a backslash or other bytes the
    // path normalizers reject, and the machine never reports `.` or `..`.
    const entryPath = (reported: string) => {
      const relative = windows ? reported.replaceAll("\\", "/") : reported;
      if (windows ? isConnectedMachineAbsolutePath(relative) : relative.startsWith("/")) {
        return relative;
      }
      if (!base) return relative;
      return `${base.endsWith("/") ? base : `${base}/`}${relative}`;
    };
    return result.fsList.entries.map((entry) => ({
      name: entry.name,
      path: entryPath(entry.path),
      type:
        entry.kind === FsEntryKind.FS_ENTRY_KIND_DIRECTORY
          ? ("dir" as const)
          : entry.kind === FsEntryKind.FS_ENTRY_KIND_FILE
            ? ("file" as const)
            : ("other" as const),
    }));
  }

  /** SDK manifest-delta `materializeEntry`: a NO-OP for selfhosted. Source
   *  materialization (cloning repos / staging files into the box) is how cloud
   *  providers prepare a fresh box; a bring-your-own machine already owns its
   *  filesystem and is prepared by the agent itself, so there is nothing to stage.
   *  Present (not absent) so the SDK's provided-session manifest apply path — which
   *  requires `applyManifest()` OR `materializeEntry()` when the agent declares
   *  entries — is satisfied without error. A session swapped from a managed
   *  sandbox can still present managed-only manifest entries here; they remain
   *  intentionally unstaged on the user-owned machine. */
  async materializeEntry(_args: { path: string; entry: unknown; runAs?: string }): Promise<void> {
    // There is deliberately no provider write for BYO compute, but the model's
    // materialization operation must still fail closed when a cached personal
    // route lost its exact-attempt authority.
    await this.admitOperation(false);
    return;
  }

  /** SDK filesystem capability `createEditor`: the apply_patch host. Applies V4A
   *  diffs over the NATS fs ops (read → applyDiff → write). `applyDiff` is the SDK's
   *  own parser, injected by the runtime barrel (the leaf cannot import it). */
  createEditor(runAs?: string): SelfhostedEditor {
    const applyDiff = injectedApplyDiff;
    if (!applyDiff) {
      throw new Error(
        "selfhosted createEditor: applyDiff not injected (the runtime barrel must call setSelfhostedApplyDiff before an agent turn binds the filesystem capability)",
      );
    }
    const pathExists = (path: string): Promise<boolean> => this.pathExists(path, runAs);
    const readText = async (path: string): Promise<string> =>
      decoder.decode(await this.readFile({ path, ...(runAs ? { runAs } : {}) }));
    // Direct writes carry the user only to a runner that honors it; older
    // runners keep their existing behavior.
    // A session that requires run-as always sends the user, so writeFile refuses
    // it on a runner without run-as instead of writing as the runner's account.
    const directWriteUser = async (): Promise<{ runAs?: string }> =>
      runAs && (this.runAsRequired || (await this.admitOperation(false)).runAsSupported)
        ? { runAs }
        : {};
    const writeText = async (
      path: string,
      content: string,
      base?: string | (() => Promise<string | undefined>),
    ): Promise<((source: string, sourceBase: string) => Promise<void>) | undefined> => {
      const bytes = encoder.encode(content);
      // Atomic publication and exact base checks matter for small edits too:
      // a direct fsWrite can be interrupted after truncating the destination.
      // Preserve legacy small moves into write-only destinations: their lazy
      // base reader would introduce a new destination-read requirement.
      if (bytes.byteLength <= SELFHOSTED_FILE_CHUNK_BYTES && typeof base === "function") {
        await this.writeFile({ path, content, createParents: true, ...(await directWriteUser()) });
        return;
      }
      const initial = await this.admitOperation(false);
      if (!this.supportsFileTransfer(initial)) {
        // Preserve small legacy writes. writeFile preflights an old transactional
        // agent's missing machine scope; agents with no transactional support
        // retain their existing single-message transport budget.
        await this.writeFile({ path, content, createParents: true, ...(await directWriteUser()) });
        return;
      }
      if (runAs && !initial.runAsSupported) {
        throw new SelfhostedControlError({
          code: ErrorCode.ERROR_CODE_UNSUPPORTED,
          message:
            "Transactional file editing does not support runAs impersonation; no file was written.",
          reason: null,
          retryable: false,
        });
      }
      const requestTransfer = this.fileTransferRequest(initial);
      const resolvedBase = typeof base === "function" ? await base() : base;
      const transferStartedAt = Date.now();
      try {
        const result = await transferEditorFile({
          path: resolveConnectedMachinePath(this.workspaceRoot, path),
          content: bytes,
          ...(resolvedBase === undefined ? {} : { baseContent: encoder.encode(resolvedBase) }),
          runAs: runAs ?? "",
          request: requestTransfer,
        });
        // Unlike physical request observations, this is a verified file outcome.
        this.emitOp({
          op: "fsWrite",
          outcome: "ok",
          healed: result.recovered,
          retries: 0,
          durationMs: Date.now() - transferStartedAt,
          machineId: this.agentId,
        });
      } catch (error) {
        this.emitOp({
          op: "fsWrite",
          outcome: "failed",
          healed: false,
          retries: 0,
          durationMs: Date.now() - transferStartedAt,
          machineId: this.agentId,
        });
        throw error;
      }
      return async (source, sourceBase) => {
        // A move is verified destination replacement followed by source cleanup,
        // not an atomic rename. Never retarget cleanup after a runner change.
        // The source check and deletion are not CAS against unrelated writers.
        try {
          const sourcePath = resolveConnectedMachinePath(this.workspaceRoot, source);
          const sourceBytes: Uint8Array[] = [];
          let offset = 0;
          let total = Infinity;
          while (offset < total) {
            const reply = await requestTransfer(crypto.randomUUID(), {
              $case: "fsRead",
              fsRead: {
                path: sourcePath,
                offset: String(offset),
                length: String(SELFHOSTED_FILE_CHUNK_BYTES),
                runAs: runAs ?? "",
              },
            });
            if (reply.error) throw agentErrorToControlError(reply.error);
            if (reply.result?.$case !== "fsRead")
              throw new Error("Source verification response missing");
            const part = reply.result.fsRead;
            total = safeWireSize(part.totalSize, "source file size");
            if (!part.content.length && offset < total)
              throw new Error("Source verification was incomplete");
            sourceBytes.push(part.content);
            offset += part.content.length;
          }
          const actual = new Uint8Array(offset);
          let cursor = 0;
          for (const chunk of sourceBytes) {
            actual.set(chunk, cursor);
            cursor += chunk.length;
          }
          if (fileContentDigest(actual) !== fileContentDigest(encoder.encode(sourceBase)))
            throw new Error("Source changed before move cleanup");
          const reply = await requestTransfer(crypto.randomUUID(), {
            $case: "fsRemove",
            fsRemove: { path: sourcePath, recursive: false, runAs: runAs ?? "" },
          });
          if (reply.error) throw agentErrorToControlError(reply.error);
          if (reply.result?.$case !== "fsRemove")
            throw new Error("Source cleanup response missing");
        } catch (cause) {
          throw new Error(
            "The destination edit was verified, but source cleanup was not verified. The move was not replayed; inspect both paths.",
            { cause },
          );
        }
      };
    };
    const deletePath = async (path: string): Promise<void> => {
      const result = await this.call({
        $case: "fsRemove",
        fsRemove: {
          path: resolveConnectedMachinePath(this.workspaceRoot, path),
          recursive: true,
          runAs: runAs ?? "",
        },
      });
      if (result.$case !== "fsRemove") {
        throw new Error(`selfhosted deleteFile: unexpected result ${result.$case}`);
      }
    };
    return {
      async createFile(operation) {
        if (await pathExists(operation.path)) {
          throw new Error(`selfhosted createFile: file already exists: ${operation.path}`);
        }
        await writeText(operation.path, applyDiff("", operation.diff, "create"));
        return {};
      },
      async updateFile(operation) {
        const current = await readText(operation.path);
        const next = applyDiff(current, operation.diff);
        const destination = operation.moveTo ?? operation.path;
        const destinationBase =
          destination === operation.path
            ? current
            : async () =>
                (await pathExists(destination)) ? await readText(destination) : undefined;
        const cleanup = await writeText(destination, next, destinationBase);
        if (operation.moveTo && destination !== operation.path) {
          if (cleanup) await cleanup(operation.path, current);
          else await deletePath(operation.path);
        }
        return {};
      },
      async deleteFile(operation) {
        await deletePath(operation.path);
        return {};
      },
    };
  }

  /** Channel-A `readFile`: read a file off the machine (binary-safe). */
  async readFile(args: { path: string; runAs?: string; maxBytes?: number }): Promise<Uint8Array> {
    const path = resolveConnectedMachinePath(this.workspaceRoot, args.path);
    const requestedBytes = args.maxBytes ?? Number.POSITIVE_INFINITY;
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalSize = Number.POSITIVE_INFINITY;

    while (offset < requestedBytes && offset < totalSize) {
      const remaining = Math.min(requestedBytes - offset, SELFHOSTED_FS_READ_CHUNK_BYTES);
      const result = await this.call({
        $case: "fsRead",
        fsRead: {
          path,
          offset: String(offset),
          length: String(remaining),
          runAs: args.runAs ?? "",
        },
      });
      if (result.$case !== "fsRead") {
        throw new Error(`selfhosted readFile: unexpected result ${result.$case}`);
      }
      totalSize = safeWireSize(result.fsRead.totalSize, "selfhosted file size");
      if (result.fsRead.content.byteLength === 0) break;
      chunks.push(result.fsRead.content);
      offset += result.fsRead.content.byteLength;
    }

    const content = new Uint8Array(offset);
    let cursor = 0;
    for (const chunk of chunks) {
      content.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return content;
  }

  private fileTransferRequest(initial: Awaited<ReturnType<SelfhostedSession["admitOperation"]>>) {
    return async (
      requestId: string,
      op: NonNullable<ControlRequest["op"]>,
    ): Promise<ControlResponse> => {
      const startedAt = Date.now();
      try {
        const current = await this.admitOperation(false);
        // The same machine's agent on a new connection (it restarted, or a
        // compute box's agent reconnected through its host): this request was
        // not sent. Typed as that replacement, as a request the transport
        // finds replaced is, so sandbox setup retries it as agent liveness.
        if (
          this.supportsFileTransfer(current) &&
          current.controlWorkspaceId === initial.controlWorkspaceId &&
          current.connectionInstanceId !== initial.connectionInstanceId
        ) {
          throw agentErrorToControlError(connectionReplacedAgentError(true), requestId);
        }
        if (
          !this.supportsFileTransfer(current) ||
          current.subject !== initial.subject ||
          current.connectionInstanceId !== initial.connectionInstanceId
        ) {
          throw new Error(
            "The authorized machine connection changed during the file transfer; the operation was not replayed.",
          );
        }
        // The exact admission this request is dispatched with decides run-as:
        // a transfer that asks for a user is refused, never sent without it.
        if (requestedRunAs(op) !== "" && !current.runAsSupported) {
          throw runAsUnsupportedError(writesFiles(op));
        }
        const connectionCurrent = this.connectionCurrentFor(current);
        const response = await this.controlRpc.request(
          current.subject,
          {
            requestId,
            epoch: this.epoch,
            op,
            resourcePolicy: undefined,
          },
          { timeoutMs: this.timeoutMs, ...(connectionCurrent ? { connectionCurrent } : {}) },
        );
        if (response.requestId !== requestId)
          throw new Error("The machine returned a mismatched file-transfer response identity.");
        const error = response.error
          ? agentErrorToControlError(response.error, requestId)
          : undefined;
        this.emitOp({
          op: op.$case,
          outcome: error || !response.result ? "failed" : "ok",
          healed: false,
          retries: 0,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          ...(error
            ? { code: error.code, reason: error.reason, faultClass: selfhostedFaultClass(error) }
            : {}),
        });
        return response;
      } catch (error) {
        this.emitOp({
          op: op.$case,
          outcome: "failed",
          healed: false,
          retries: 0,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          ...(error instanceof SelfhostedControlError
            ? { code: error.code, reason: error.reason, faultClass: selfhostedFaultClass(error) }
            : {}),
        });
        throw error;
      }
    };
  }

  private supportsFileTransfer(
    admission: Awaited<ReturnType<SelfhostedSession["admitOperation"]>>,
  ): boolean {
    return (
      admission.transactionalFsWriteSupported &&
      (this.epoch !== 0 || admission.transactionalFsWriteMachineSupported)
    );
  }

  /** Write a file onto the machine (the fs surface the descriptor advertises). */
  async writeFile(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    append?: boolean;
    runAs?: string;
  }): Promise<number> {
    const content = typeof args.content === "string" ? encoder.encode(args.content) : args.content;
    const runAs = args.runAs ?? "";
    // One admission decides run-as support and carries the write: a reconnect
    // between a separate check and the dispatch could otherwise reach a runner
    // that never advertised run-as.
    const initial = await this.admitOperation(false);
    if (runAs && !initial.runAsSupported) throw runAsUnsupportedError(true);
    if (content.byteLength > SELFHOSTED_FILE_CHUNK_BYTES && !args.append) {
      if (initial.transactionalFsWriteSupported && !this.supportsFileTransfer(initial)) {
        throw new SelfhostedControlError({
          code: ErrorCode.ERROR_CODE_UNSUPPORTED,
          message:
            "This Connected Machine's agent requires a session route epoch for transactional writes. Machine-addressed writes are limited to 262144 bytes (256 KiB) until the agent is updated; no file was written.",
          reason: null,
          retryable: false,
        });
      }
      if (initial.transactionalFsWriteSupported) {
        const asUser = runAs ? { runAs } : {};
        const baseContent = (await this.pathExists(args.path, runAs || undefined))
          ? await this.readFile({ path: args.path, ...asUser })
          : undefined;
        await transferEditorFile({
          path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
          content,
          ...(baseContent === undefined ? {} : { baseContent }),
          createParents: args.createParents ?? true,
          runAs,
          request: this.fileTransferRequest(initial),
        });
        return content.byteLength;
      }
    }
    const result = await this.call(
      {
        $case: "fsWrite",
        fsWrite: {
          path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
          content,
          createParents: args.createParents ?? true,
          append: args.append ?? false,
          mode: 0,
          runAs,
        },
      },
      this.timeoutMs,
      initial,
    );
    if (result.$case !== "fsWrite") {
      throw new Error(`selfhosted writeFile: unexpected result ${result.$case}`);
    }
    return Number(result.fsWrite.bytesWritten);
  }

  /** Stage one bounded controller-owned authority file outside the workspace.
   * The exact private path is deliberately narrower than the ordinary fs
   * surface, and the explicit wire mode keeps the file private even when the
   * Connected Machine agent was launched under a permissive umask. */
  async writePlacementPrivate(args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
    runAs?: string;
  }): Promise<number> {
    const path = selfhostedPlacementPrivatePath(args.path);
    const content = typeof args.content === "string" ? encoder.encode(args.content) : args.content;
    if (content.byteLength > SELFHOSTED_PLACEMENT_PRIVATE_FILE_MAX_BYTES) {
      throw new TypeError("selfhosted placement-private content is invalid");
    }
    const result = await this.call({
      $case: "fsWrite",
      fsWrite: {
        path,
        content,
        createParents: args.createParents ?? true,
        append: false,
        mode: 0o600,
        // Controller-owned authority stays the agent's.
        runAs: "",
      },
    });
    if (result.$case !== "fsWrite") {
      throw new Error(`selfhosted writePlacementPrivate: unexpected result ${result.$case}`);
    }
    return Number(result.fsWrite.bytesWritten);
  }

  /** Idempotently remove only an Opengeni placement-private authority file.
   * This uses the filesystem control op rather than exec, so cleanup still
   * runs when the consuming command fails before a child process starts. */
  async deletePlacementPrivate(path: string, _runAs?: string): Promise<void> {
    const privatePath = selfhostedPlacementPrivatePath(path);
    try {
      const result = await this.call({
        $case: "fsRemove",
        fsRemove: { path: privatePath, recursive: false, runAs: "" },
      });
      if (result.$case !== "fsRemove") {
        throw new Error(`selfhosted deletePlacementPrivate: unexpected result ${result.$case}`);
      }
    } catch (error) {
      if (error instanceof SelfhostedControlError && error.osNotFound) return;
      throw error;
    }
  }

  /** List a directory on the machine. */
  async listFiles(args: {
    path: string;
    recursive?: boolean;
    runAs?: string;
  }): Promise<NonNullable<ControlResponse["result"]> & { $case: "fsList" }> {
    const result = await this.call({
      $case: "fsList",
      fsList: {
        path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
        recursive: args.recursive ?? false,
        runAs: args.runAs ?? "",
      },
    });
    if (result.$case !== "fsList") {
      throw new Error(`selfhosted listFiles: unexpected result ${result.$case}`);
    }
    return result;
  }

  /** Stat a path on the machine. */
  async statFile(args: { path: string; runAs?: string }): Promise<{ exists: boolean }> {
    const result = await this.call({
      $case: "fsStat",
      fsStat: {
        path: resolveConnectedMachinePath(this.workspaceRoot, args.path),
        runAs: args.runAs ?? "",
      },
    });
    if (result.$case !== "fsStat") {
      throw new Error(`selfhosted statFile: unexpected result ${result.$case}`);
    }
    return { exists: result.fsStat.exists };
  }
}

/** Runs commands on the machine and keeps the ones that outlive their call. @internal */
class SelfhostedCommands extends SelfhostedFiles {
  /** Attach only to operations adopted by this exact live session. Output and
   * terminal settlement are durable control work, never model observation. */
  async refreshOwnedCommand(commandId: string): Promise<boolean> {
    const read = this.ownedCommandReaders.get(commandId);
    if (!read) return false;
    let pending = this.commandRefreshes.get(commandId);
    if (!pending) {
      pending = read();
      this.commandRefreshes.set(commandId, pending);
    }
    try {
      await pending;
    } finally {
      if (this.commandRefreshes.get(commandId) === pending) this.commandRefreshes.delete(commandId);
    }
    return true;
  }

  /** The effective clamped exec process deadline (ms). 0 means no process
   *  deadline; positive configured values are clamped to the wire-safe range.
   *  Public so adapters that project a
   *  structured command receipt can report the exact deadline the agent enforces
   *  instead of repeating (and potentially drifting from) this normalization. */
  get effectiveExecDeadlineMs(): number {
    // Production always threads the setting explicitly (default 0). Preserve the
    // short control timeout only for structural/test callers that omit the newer
    // exec field entirely, so those callers remain safely bounded.
    const configured = Math.trunc(this.execTimeoutMs ?? this.timeoutMs);
    if (configured <= 0) return 0;
    return Math.min(configured, SELFHOSTED_MAX_EXEC_TIMEOUT_MS);
  }

  private async prepareSecretExec(
    args: SelfhostedExecArgs,
    requestedShell: string | undefined,
  ): Promise<{
    command: string;
    /** Set when references were spliced: the command must run through this shell. */
    shell: string | null;
    env: Record<string, string>;
    /** Credential profile variables, below every other variable Opengeni sets. */
    profileEnv: Record<string, string>;
  } | null> {
    const carry = secretExecCarryFor(args.cmd);
    if (!carry) return null;
    const profileEnv = profileEnvironmentOf(carry);
    // Profile variables only: the command and its shell stay exactly as given.
    if (!carryHasReferences(carry)) return { command: args.cmd, shell: null, env: {}, profileEnv };
    const dialect = carry.spliced ? "posix" : this.describeShellDialect(requestedShell);
    const spliced = spliceCarry(carry, dialect);
    const command = carry.spliced ? args.cmd : args.cmd.split(carry.command).join(spliced.text);
    const env = await secretExecEnvironment(carry, spliced, async (file) => {
      // Best-effort cleanup covers the scope from before its first write, so
      // a write that fails part-way is removed too.
      this.secretScopes.add(carry.scope);
      await this.writePlacementPrivate({ ...file, createParents: true });
    });
    const shell = requestedShell || (dialect === "powershell" ? "powershell" : "/bin/sh");
    return { command, shell, env, profileEnv };
  }

  /**
   * Remove this attempt's secret files from the machine (attempt end). Uses the
   * recursive filesystem control op, not a shell, so it works on any host OS
   * and runs even when the consuming command never started.
   */
  async clearSecretFilesForAttempt(scope?: string): Promise<void> {
    const scopes = scope === undefined ? [...this.secretScopes] : [scope];
    for (const entry of scopes) {
      const path = selfhostedPlacementPrivatePath(secretScopeDirectory(entry));
      try {
        const result = await this.call({
          $case: "fsRemove",
          fsRemove: { path, recursive: true, runAs: "" },
        });
        if (result.$case !== "fsRemove") {
          throw new Error(`selfhosted clearSecretFiles: unexpected result ${result.$case}`);
        }
      } catch (error) {
        if (!(error instanceof SelfhostedControlError && error.osNotFound)) throw error;
      }
      this.secretScopes.delete(entry);
    }
  }

  /** Channel-A `exec`: run a command on the machine and return its output. */
  async exec(args: SelfhostedExecArgs): Promise<SelfhostedExecResult> {
    return await this.execInternal(args, "terminal");
  }

  /** Structured counterpart of execCommand: a bounded observation may yield
   * only after the existing session ledger accepts custody. Never a process
   * deadline. Callers without adoption hooks remain terminal. */
  async execWithYield(args: SelfhostedExecArgs): Promise<SelfhostedExecResult> {
    return await this.execInternal(args, "session");
  }

  /**
   * Start an internal job the platform runs for itself, such as a workspace
   * file transfer, that outlives the request starting it. Like
   * {@link execWithYield}, it returns once `yieldTimeMs` passes while the job
   * keeps running (exitCode null), or its result if it finished sooner; but
   * custody passes to `retainInternalJob`, never to the session's visible
   * command ledger, and its output is not recorded. The reconciler settles the
   * job's exit or loss like any connected command, silently. Never a blocking
   * exec: without that custody this refuses before anything runs.
   */
  async execRetainedJob(args: SelfhostedExecArgs): Promise<SelfhostedExecResult> {
    if (!this.retainInternalJob) throw internalJobCustodyUnavailable();
    return await this.execInternal(args, "internal");
  }

  /** Internal controller transport: stream private request bytes over the
   * existing command channel, never through argv, environment or host files. */
  async execWithInput(
    args: SelfhostedExecArgs & { stdin: Uint8Array },
  ): Promise<SelfhostedExecResult> {
    if (args.stdin.byteLength > SELFHOSTED_PLACEMENT_PRIVATE_MAX_BYTES) {
      throw new RangeError("controller command input is too large");
    }
    return await this.execInternal(args, "terminal", args.stdin.slice());
  }

  private async execInternal(
    args: SelfhostedExecArgs,
    custody: SelfhostedExecCustody,
    stdin: Uint8Array = new Uint8Array(0),
  ): Promise<SelfhostedExecResult> {
    // Mint once before local preflight so a proven refusal can settle exactly
    // this command's turn registration, including SDK-rendered error paths.
    const opId = nextDurableOpId() ?? `anon_${crypto.randomUUID()}`;
    const stopping = new AbortController();
    this.commandsStopping.set(opId, stopping);
    try {
      return await this.execAdmitted(args, custody, stdin, opId, stopping.signal);
    } finally {
      if (this.commandsStopping.get(opId) === stopping) this.commandsStopping.delete(opId);
    }
  }

  private async execAdmitted(
    args: SelfhostedExecArgs,
    custody: SelfhostedExecCustody,
    stdin: Uint8Array,
    opId: string,
    stopped: AbortSignal,
  ): Promise<SelfhostedExecResult> {
    let admission: Awaited<ReturnType<SelfhostedSession["admitCommand"]>>;
    let execReq: ExecRequest;
    let opStreamClient: OpStreamExecClient | undefined;
    // 0 deliberately means no process deadline. That contract is safe only over
    // op-stream: its liveness probes, replay, and cancellation do not depend on a
    // request/reply timer or a monolithic response.
    const totalTimeoutMs = this.effectiveExecDeadlineMs;
    // One absolute deadline covers admission, preparation, dispatch and every
    // re-admission; the runner is sent only the time left.
    const deadlineAt = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0;
    const execStartedAt = Date.now();
    // Why an earlier attempt did not run, if one did not.
    let notRun: unknown;
    const expired = () => notRun ?? agentErrorToControlError(timeoutAgentError());
    // A start that provably reached no agent before its connection was
    // replaced is admitted again, to the new connection, within the same deadline. The
    // earlier attempt keeps its own destination; nothing is rebound.
    for (let readmissions = 0; ; readmissions += 1) {
      let executionTimeoutMs = 0;
      let ghWithoutProxy = false;
      try {
        // Stopped before this (re-)admission: never started.
        if (stopped.aborted) throw commandCancelledBeforeStart();
        // Admission is the only mutable-policy read. Everything below retains
        // its exact connection/capability/policy snapshot through completion.
        admission = await beforeExecDeadline(
          untilStopped(this.admitCommand(), stopped),
          deadlineAt,
          expired,
        );
        const requestedShell = args.shell?.trim();
        // Secret references (design §10.3, connected machines): splice in the
        // machine's dialect and deliver the values natively in ExecRequest.env.
        // With no explicit shell the command is forced through a known one
        // (`/bin/sh -c` on POSIX, `powershell -NoProfile -NonInteractive
        // -Command` on Windows) so the splice matches the parser. `args.cmd`
        // (references) remains the command recorded for background adoption.
        const secret = await beforeExecDeadline(
          this.prepareSecretExec(args, requestedShell),
          deadlineAt,
          expired,
        );
        if (deadlineAt > 0) {
          executionTimeoutMs = deadlineAt - Date.now();
          if (executionTimeoutMs <= 0) throw expired();
        }
        const commandText = secret?.command ?? args.cmd;
        const spliced = secret?.shell != null;
        const shell = secret?.shell ?? requestedShell;
        // Attempt-local values (the Codemode bearer, the person's Git broker
        // credentials) may be prepared on demand. They only enrich the
        // command: a provider failure runs it without them. Waiting for them
        // counts against the command's deadline and ends if it is stopped.
        const transientEnv = this.transientExecEnvironment
          ? await beforeExecDeadline(
              untilStopped(
                Promise.resolve()
                  .then(() => this.transientExecEnvironment!())
                  .catch((): Readonly<Record<string, string>> => ({})),
                stopped,
              ),
              deadlineAt,
              expired,
            )
          : {};
        if (deadlineAt > 0) {
          executionTimeoutMs = deadlineAt - Date.now();
          if (executionTimeoutMs <= 0) throw expired();
        }
        // The person's gh proxy request rides the transient environment; it is
        // always taken out, and sent only to a runner that advertises it.
        const gateway = takeGitHubGatewayRequest(transientEnv);
        // This session told the agent gh acts as the person (or requires it);
        // a runner without the proxy must not let gh use the machine's login.
        ghWithoutProxy =
          gateway.proxy !== undefined &&
          (this.githubGatewayProxySupported || this.githubGatewayRequired) &&
          !admission.githubGatewayProxySupported;
        execReq = {
          // An explicit shell is encoded as direct argv so every agent version honors
          // it. With no explicit shell, preserve the existing machine-owned default
          // shell behavior byte-for-byte.
          command: shell
            ? explicitShellArgv(shell, commandText, spliced ? false : args.login === true)
            : [commandText],
          shell: !shell,
          // Relative paths resolve from the exact host root, while absolute paths
          // retain their literal machine meaning. In particular, "/workspace" is
          // sent as the real absolute path "/workspace".
          cwd: resolveConnectedMachinePath(this.workspaceRoot, args.workdir),
          // The machine owns its ambient shell environment and ordinary credentials.
          // Only attempt-local values explicitly supplied by the worker cross here;
          // snapshot now so a later renewal cannot mutate an in-flight request.
          // Credential profile variables come first, so Opengeni's own values
          // win over them and the command's own assignments win over both;
          // Git config entries from both layers are kept (see
          // mergeGitConfigEnvironment).
          env: {
            ...mergeGitConfigEnvironment(secret?.profileEnv ?? {}, gateway.environment),
            ...(secret?.env ?? {}),
            ...(ghWithoutProxy ? GH_WITHOUT_PROXY_ENVIRONMENT : {}),
          },
          stdin,
          timeoutMs: executionTimeoutMs,
          // Only a runner that advertises run-as receives a user; older runners
          // keep running the command as their own account unless this session
          // requires run-as. Decided on the exact admission this command uses.
          runAs: this.execRunAs(args.runAs ?? "", admission.runAsSupported),
          githubGateway: admission.githubGatewayProxySupported ? gateway.proxy : undefined,
        };
        opStreamClient = this.opStreamClientFor(admission);
        if (!opStreamClient) throw execRequiresOpStream();
        // Stopped while it was still being admitted: never started.
        if (stopped.aborted) throw commandCancelledBeforeStart();
      } catch (error) {
        // This region has issued no command RPC and registered no live consumer.
        // This local fact, not the error's code/shape, proves non-dispatch,
        // and the error carries it on, so a caller may run the command again.
        notifyRemoteOperationNotDispatched(opId);
        // An earlier attempt was left unreported to be admitted again.
        if (startReachedNoReplacedAgent(notRun)) this.emitExecFailure(notRun, execStartedAt);
        throw neverSentBeforeDispatch(error);
      }
      try {
        const result = await this.execViaOpStream(
          opStreamClient,
          admission,
          execReq,
          executionTimeoutMs,
          custody !== "terminal"
            ? Math.min(
                SELFHOSTED_BACKGROUND_MAX_YIELD_MS,
                Math.max(1, Math.trunc(args.yieldTimeMs ?? SELFHOSTED_BACKGROUND_DEFAULT_YIELD_MS)),
              )
            : 0,
          args.cmd,
          opId,
          readmissions,
          custody,
        );
        return ghWithoutProxy ? { ...result, ghWithoutProxy: true } : result;
      } catch (error) {
        if (error instanceof OpStreamUnavailableError) {
          throw execRequiresOpStream(error);
        }
        if (startReachedNoReplacedAgent(error)) {
          if (
            readmissions < SELFHOSTED_EXEC_READMISSIONS_MAX &&
            (deadlineAt === 0 || Date.now() < deadlineAt)
          ) {
            notRun = error;
            continue;
          }
          // Not re-admitted after all: report the failed operation that
          // `execViaOpStream` left to this decision.
          if (readmissions < SELFHOSTED_EXEC_READMISSIONS_MAX) {
            this.emitExecFailure(error, execStartedAt);
          }
        }
        // No OpStart reached any agent (a replaced connection, or a deadline
        // spent before the start was sent): there is nothing to stop or await.
        if (error instanceof SelfhostedControlError && error.neverSent) {
          notifyRemoteOperationNotDispatched(opId);
        }
        throw error;
      }
    }
  }

  /**
   * The op-stream exec path: the SAME `ExecRequest`, streamed (see
   * op-stream.ts). The durable op id comes from the tool-call correlation
   * context (`{callId}:{ordinal}` — B1) when this exec runs inside an SDK tool
   * invocation; a non-tool caller falls back to a random unique id (never
   * collides, merely not stable across a turn re-dispatch). Emits the standard
   * per-op observation, with `replyBytes` filled from the reassembled stream
   * (the field the framed transport was designed to own).
   */
  private async execViaOpStream(
    client: OpStreamExecClient,
    admission: Awaited<ReturnType<SelfhostedSession["admitCommand"]>>,
    execReq: ExecRequest,
    executionTimeoutMs: number,
    backgroundYieldMs: number,
    command: string,
    opId: string,
    /** Earlier attempts whose start reached no agent before its connection
     * was replaced. While another is allowed, such a failure is admitted
     * again, not reported as a failed operation; a success after them is
     * reported as recovered. */
    readmissions: number,
    /** Who takes custody once it yields or its machine stops answering: the
     * session's visible command ledger, or (`internal`) retainInternalJob. */
    custody: SelfhostedExecCustody,
  ): Promise<SelfhostedExecResult> {
    const startedAt = Date.now();
    const readmitsReplacedStart = readmissions < SELFHOSTED_EXEC_READMISSIONS_MAX;
    let adoptedCommandId: string | null = null;
    let ownershipTransferPending = false;
    let terminalProof = false;
    let foregroundFinished = false;
    let abandonment: Promise<void> | null = null;
    // The start reached no agent before its connection was replaced: it
    // never ran.
    let notDispatched = false;
    const retainedOutput: RetainedOpStreamOutput = {
      stdout: [],
      stderr: [],
      applied: { stdout: 0n, stderr: 0n },
    };
    this.inFlightOpStreamClients.set(opId, client);
    this.inFlightOpStreamOutput.set(opId, retainedOutput);
    const internalJob = custody === "internal";
    const retainInternalJob = this.retainInternalJob;
    // An internal job is recorded only as internal, never as a visible command.
    const recordAbandoned: SelfhostedSessionDeps["abandonCommand"] = internalJob
      ? retainInternalJob
        ? async (abandoned) =>
            await retainInternalJob({
              ...abandoned,
              purpose: "workspace_transfer",
              abandoned: true,
            })
        : undefined
      : this.abandonCommand;
    const yieldBackground =
      backgroundYieldMs > 0 &&
      (internalJob ? retainInternalJob !== undefined : this.adoptBackgroundCommand !== undefined);
    const earlyYield = new AbortController();
    const abandon = async (): Promise<void> => {
      if (adoptedCommandId) return;
      if (!recordAbandoned) throw new Error("No durable command custody is available");
      abandonment ??= (async () => {
        notifyDurableOpOwnershipTransferStarted(opId);
        try {
          const abandoned = await recordAbandoned({
            controlWorkspaceId: admission.controlWorkspaceId,
            enrollmentId: this.agentId,
            connectionInstanceId: admission.connectionInstanceId,
            opId,
            command,
          });
          adoptedCommandId = abandoned.commandId;
          notifyDurableOpOwnershipTransferred(opId);
          if (this.inFlightOpStreamClients.get(opId) === client) {
            this.inFlightOpStreamClients.delete(opId);
            this.inFlightOpStreamOutput.delete(opId);
          }
        } catch (error) {
          notifyDurableOpOwnershipTransferFailed(opId);
          throw error;
        }
      })();
      try {
        await abandonment;
      } finally {
        abandonment = null;
      }
    };
    const remoteControl: RemoteOperationControl = {
      abandonExecCommand: async (requestedOpId, options) => {
        if (
          requestedOpId !== opId ||
          (!foregroundFinished && options?.consumerEnding !== true) ||
          terminalProof ||
          notDispatched ||
          // A background yield is adopting this operation right now; its own
          // commit releases the caller's fence.
          ownershipTransferPending
        )
          return false;
        if (!recordAbandoned) return false;
        // The command's original consumer has ended, or is ending with its
        // worker. Reuse its exact launch identity even if the machine never
        // answers again or an earlier adoption failed. No OpStart, route
        // lookup, or output ACK is needed. A foreground wait still pending
        // keeps running; if it completes, it settles the adopted command.
        await abandon();
        return true;
      },
      yieldExecCommand: (requestedOpId) => {
        if (requestedOpId !== opId || !yieldBackground) return false;
        earlyYield.abort();
        return true;
      },
      cancelExecCommand: async (requestedOpId) => {
        if (requestedOpId !== opId) return false;
        // Never admitted again after this, should this start prove never sent.
        this.commandsStopping.get(opId)?.abort();
        await client.cancel(opId);
        return true;
      },
      observeExecCommand: async (requestedOpId) => {
        if (requestedOpId !== opId) {
          throw new Error("Remote operation observer received a different operation id");
        }
        return await this.observeExecCommandWithClient(opId, client, retainedOutput);
      },
    };
    notifyRemoteOperationTransportSelected(remoteControl);
    try {
      const wallMs =
        executionTimeoutMs > 0 ? executionTimeoutMs + SELFHOSTED_EXEC_REPLY_GRACE_MS : 0;
      const result = yieldBackground
        ? await client.execWithYield(opId, execReq, executionTimeoutMs, wallMs, {
            yieldMs: backgroundYieldMs,
            yieldSignal: earlyYield.signal,
            captureOutput: async (frames) => {
              // An internal job's output is nobody's to read.
              if (adoptedCommandId && !internalJob)
                await this.captureBackgroundCommandOutput?.(adoptedCommandId, frames);
            },
            onYield: async () => {
              // The ending attempt already handed this operation to the
              // command ledger (abandonExecCommand): one record per operation.
              if (abandonment) await abandonment.catch(() => undefined);
              if (adoptedCommandId) return;
              ownershipTransferPending = true;
              notifyDurableOpOwnershipTransferStarted(opId);
              if (internalJob) {
                // Internal custody: the reconciler settles it silently, and
                // no model reads it, so it gets no output reader.
                const retained = await retainInternalJob!({
                  controlWorkspaceId: admission.controlWorkspaceId,
                  enrollmentId: this.agentId,
                  connectionInstanceId: admission.connectionInstanceId,
                  opId,
                  command,
                  purpose: "workspace_transfer",
                });
                adoptedCommandId = retained.commandId;
                ownershipTransferPending = false;
                notifyDurableOpOwnershipTransferred(opId);
                return;
              }
              const adopted = await this.adoptBackgroundCommand!({
                controlWorkspaceId: admission.controlWorkspaceId,
                enrollmentId: this.agentId,
                connectionInstanceId: admission.connectionInstanceId,
                opId,
                command,
              });
              adoptedCommandId = adopted.commandId;
              this.ownedCommandReaders.set(adopted.commandId, async () => {
                let replay: Awaited<ReturnType<OpStreamExecClient["readExisting"]>>;
                try {
                  replay = await client.readExisting(opId, 250, async (frames) => {
                    await this.captureBackgroundCommandOutput?.(adopted.commandId, frames);
                  });
                } catch (error) {
                  // Its collection already stored and released the result:
                  // the command record answers the read, not the runner.
                  if (!isReleasedOpError(error)) throw error;
                  this.ownedCommandReaders.delete(adopted.commandId);
                  return;
                }
                const terminal = replay.status === "completed" ? replay : replay.terminal;
                const outputReceipt =
                  replay.outputReceipt ??
                  (replay.status === "running" ? replay.terminal?.outputReceipt : undefined);
                if (terminal) {
                  await this.settleBackgroundCommand?.({
                    commandId: adopted.commandId,
                    controlWorkspaceId: admission.controlWorkspaceId,
                    enrollmentId: this.agentId,
                    connectionInstanceId: admission.connectionInstanceId,
                    opId,
                    outcome: "exited",
                    ...(this.captureBackgroundCommandOutput && outputReceipt
                      ? { outputReceipt }
                      : {}),
                    exitCode: terminal.outcome.response.exitCode,
                    backgroundChildrenStopped: terminal.outcome.response.backgroundChildrenStopped,
                    reason: terminal.outcome.failure
                      ? `op_failure_${terminal.outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128)}`
                      : "op_exit",
                    ...(terminal.outcome.failure
                      ? {
                          failure: {
                            code: terminal.outcome.failure.failureCode
                              .replace(/[^A-Za-z0-9_-]/g, "_")
                              .slice(0, 128),
                            detail: terminal.outcome.failure.failureDetail,
                            retryable: false as const,
                          },
                        }
                      : {}),
                  });
                  this.ownedCommandReaders.delete(adopted.commandId);
                  if (terminal.outcome.failure)
                    throw runnerFailureToControlError(terminal.outcome.failure);
                }
              });
              ownershipTransferPending = false;
              notifyDurableOpOwnershipTransferred(opId);
            },
          })
        : {
            status: "completed" as const,
            outcome: await client.exec(opId, execReq, executionTimeoutMs, wallMs),
          };
      if (result.status === "running") {
        terminalProof = result.terminal !== undefined;
        if (result.terminal && adoptedCommandId) {
          await Promise.resolve(
            this.settleBackgroundCommand?.({
              commandId: adoptedCommandId,
              controlWorkspaceId: admission.controlWorkspaceId,
              enrollmentId: this.agentId,
              connectionInstanceId: admission.connectionInstanceId,
              opId,
              outcome: "exited",
              ...(this.captureBackgroundCommandOutput && result.terminal.outputReceipt
                ? { outputReceipt: result.terminal.outputReceipt }
                : {}),
              exitCode: result.terminal.outcome.response.exitCode,
              backgroundChildrenStopped: result.terminal.outcome.response.backgroundChildrenStopped,
              reason: result.terminal.outcome.failure
                ? `op_failure_${result.terminal.outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128)}`
                : "op_exit",
              ...(result.terminal.outcome.failure
                ? {
                    failure: {
                      code: result.terminal.outcome.failure.failureCode
                        .replace(/[^A-Za-z0-9_-]/g, "_")
                        .slice(0, 128),
                      detail: result.terminal.outcome.failure.failureDetail,
                      retryable: false as const,
                    },
                  }
                : {}),
            }),
          ).catch(() => undefined);
        }
        const retries = result.heals + result.startRetries + readmissions;
        this.emitOp({
          op: "exec",
          outcome: "ok",
          healed: retries > 0,
          retries,
          durationMs: Date.now() - startedAt,
          machineId: this.agentId,
          replyBytes: result.replyBytes,
          ...(retries > 0
            ? { faultClass: result.heals + readmissions > 0 ? "reconnecting" : "draining" }
            : {}),
        });
        const stdout = decoder.decode(result.stdout);
        const stderr = decoder.decode(result.stderr);
        return {
          output: stdout,
          stdout,
          stderr,
          exitCode: null,
          timedOut: false,
          backgroundCommandId: adoptedCommandId!,
          backgroundOpId: result.opId,
        };
      }
      terminalProof = true;
      const outcome = result.outcome;
      if (adoptedCommandId) {
        await Promise.resolve(
          this.settleBackgroundCommand?.({
            commandId: adoptedCommandId,
            controlWorkspaceId: admission.controlWorkspaceId,
            enrollmentId: this.agentId,
            connectionInstanceId: admission.connectionInstanceId,
            opId,
            outcome: "exited",
            exitCode: outcome.response.exitCode,
            backgroundChildrenStopped: outcome.response.backgroundChildrenStopped,
            reason: outcome.failure
              ? `op_failure_${outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128)}`
              : "op_exit",
            ...(outcome.failure
              ? {
                  failure: {
                    code: outcome.failure.failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128),
                    detail: outcome.failure.failureDetail,
                    retryable: false as const,
                  },
                }
              : {}),
          }),
        ).catch(() => undefined);
      }
      const retries = outcome.heals + outcome.startRetries + readmissions;
      this.emitOp({
        op: "exec",
        outcome: "ok",
        healed: retries > 0,
        retries,
        durationMs: Date.now() - startedAt,
        machineId: this.agentId,
        replyBytes: outcome.replyBytes,
        // A healed op's class: attach heals and re-admissions after a replaced
        // agent are link blips (reconnecting); start retries without them were
        // admission backpressure (draining).
        ...(retries > 0
          ? { faultClass: outcome.heals + readmissions > 0 ? "reconnecting" : "draining" }
          : {}),
      });
      const nativeResult = execResultToChannelA(outcome.response, executionTimeoutMs);
      retainedOutput.completed = { status: "completed", result: nativeResult };
      return nativeResult;
    } catch (error) {
      if (
        !terminalProof &&
        !adoptedCommandId &&
        !ownershipTransferPending &&
        !(error instanceof OpStreamUnavailableError && error.unavailableKind === "transport") &&
        !(
          error instanceof SelfhostedControlError &&
          (error.neverSent || error.agentOffline || error.reason === "agent_reconnecting")
        )
      ) {
        // A refused spawn can leave a terminal registry record without any
        // output pump or exit frame. An RPC error alone proves nothing; ask the
        // exact launch runner before releasing the turn's physical writer. A
        // start or attach that already met the runner's cancel-before-start
        // tombstone carries that same proof, so it needs no second query.
        try {
          if (
            error instanceof OpTombstonedError ||
            isZeroFrameTerminalOperation(await client.query(opId), opId)
          ) {
            terminalProof = true;
            notifyRemoteOperationNotDispatched(opId);
          }
        } catch {
          // Preserve both custody and the original failure when proof is lost.
        }
      }
      if (ownershipTransferPending && !adoptedCommandId) {
        // The live consumer's failed-adoption cleanup has also rejected. Its
        // exact client remains retained below, so turn cleanup must rejoin it.
        ownershipTransferPending = false;
        notifyDurableOpOwnershipTransferFailed(opId);
      }
      if (error instanceof OpStreamUnavailableError) throw error;
      let controlError =
        error instanceof SelfhostedControlError
          ? error
          : new SelfhostedControlError({
              message: errorMessage(error),
              code: ErrorCode.ERROR_CODE_PROTOCOL,
              reason: null,
              retryable: false,
            });
      // Whether this catch durably recorded a stop request for the command.
      let stopRecorded = false;
      if (
        !terminalProof &&
        !adoptedCommandId &&
        !controlError.neverSent &&
        (machineStoppedAnswering(controlError) || controlError.connectionReplaced) &&
        recordAbandoned
      ) {
        // The machine went away mid-operation, or its agent came back on a new
        // connection. The command may still run on the old one (a new
        // connection does not prove the old process is gone), but only that
        // agent can stop or report it, so this caller must not wait for it.
        // Hand it to the session's command ledger with a stop request bound to
        // the exact old connection; the reconciler stops it if that agent
        // answers again, or settles it once its runner is retired. If recording
        // fails, cleanup keeps ownership.
        try {
          await abandon();
          stopRecorded = true;
        } catch {
          // Retained exact control retries durable custody during finalization.
        }
      }
      const startConfirmed = controlError.detail[START_CONFIRMED_DETAIL_KEY];
      if (controlError.connectionReplaced && startConfirmed !== undefined) {
        // Say a stop was requested only when the ledger has recorded one.
        controlError = agentErrorToControlError(
          commandOutcomeUnknownAfterReplacementAgentError({
            startConfirmed: startConfirmed === "1",
            stopRequested: stopRecorded,
          }),
        );
      }
      if (!(readmitsReplacedStart && startReachedNoReplacedAgent(controlError))) {
        this.emitExecFailure(controlError, startedAt);
      }
      // The op stream marks a failure never-sent only when no OpStart
      // reached any agent: nothing of it ran, so nothing needs custody.
      if (controlError.neverSent) notDispatched = true;
      if (controlError.detail[AGENT_UNRESPONSIVE_DETAIL_KEY] !== undefined) {
        // The agent answered nothing for the bound: say what kind of machine
        // stopped answering and what was done about it, after the command's
        // custody is settled above.
        const recovery = await this.recoverUnresponsiveAgent().catch(
          () => "restart_failed" as const,
        );
        controlError = withDetail(controlError, {
          [AGENT_UNRESPONSIVE_MACHINE_DETAIL_KEY]:
            this.backendId === "compute" ? "compute" : "connected_machine",
          [AGENT_UNRESPONSIVE_RECOVERY_DETAIL_KEY]: recovery ?? "none",
        });
      }
      throw controlError;
    } finally {
      foregroundFinished = true;
      // An observer failure does not prove that the exact provider operation
      // stopped. Keep its launch client available for cancellation and
      // readExisting recovery; only terminal proof or durable adoption releases
      // this process-local custody entry.
      if (terminalProof || adoptedCommandId || notDispatched) {
        this.inFlightOpStreamClients.delete(opId);
        this.inFlightOpStreamOutput.delete(opId);
      }
    }
  }

  /**
   * The result/turn-end durability hook: persists each settled op's frontier
   * to the journal, then final-acks it on the wire (licensing the runner to GC
   * its retained frames). A tool-scoped call releases only that tool's output
   * after its result is durably recorded. Omit scope only once every settled
   * result has been accepted at the complete turn or one-off API boundary.
   * A no-op for sessions without the op-stream transport.
   */
  async finalizeOpStreamOps(toolCallIds?: readonly string[]): Promise<void> {
    for (const client of this.opStreamClients.values()) {
      await client.finalizeSettledOps(toolCallIds);
    }
  }

  // ── The agent-turn provided-session contract (over the SAME NATS primitives) ──
  // These are what the @openai/agents shell/filesystem/skills capabilities call on
  // the ACTIVE session once the routing proxy resolves selfhosted. They reuse the
  // exec/fs ops above; the machine owns its filesystem (materialization is a no-op).

  /** SDK shell capability `execCommand`: the `exec_command` tool. Selfhosted exec
   *  is non-interactive (no PTY) — `tty` is ignored; `supportsPty()` is false so
   *  the SDK never offers a stdin session.
   *
   *  Docker/unix-local return `formatExecResponse` (exit code + combined
   *  stdout/stderr). This path must match that contract: returning raw stdout
   *  made `ls` ENOENT and `npx --help` look like success with empty output.
   *  The structured `exec()` result stays split for Channel-A parsers; the
   *  deadline hint already lands on stderr there and is included in this body.
   *
   *  `maxOutputTokens` bounds the body in both branches with the same head-and-
   *  tail `truncateOutput` (and "Original token count" line) that the SDK local
   *  shell and Modal use. The status header, the background handles
   *  and the child-cleanup notice stay outside the bound so they are never cut. */
  async execCommand(args: SelfhostedExecArgs): Promise<string> {
    const startedAt = Date.now();
    const result = await this.execWithYield(this.withExecCommandDefaultShell(args));
    const output = truncateOutput(
      joinExecCommandOutput(result.stdout, result.stderr),
      args.maxOutputTokens,
    );
    if (result.backgroundCommandId && result.backgroundOpId) {
      return [
        `Command running in background with command ID ${result.backgroundCommandId}.`,
        `Connected Machine operation ${result.backgroundOpId} remains pinned to its launch daemon.`,
        ...(output.originalTokenCount !== undefined
          ? [`Original token count: ${output.originalTokenCount}`]
          : []),
        ...(output.text ? ["", "Output:", output.text] : []),
      ].join("\n");
    }
    const exitCode =
      typeof result.exitCode === "number" && Number.isSafeInteger(result.exitCode)
        ? result.exitCode
        : 1;
    const formatted = formatExecResponse({
      output: output.text,
      wallTimeSeconds: Math.max(0, Date.now() - startedAt) / 1000,
      exitCode,
      ...(output.originalTokenCount !== undefined
        ? { originalTokenCount: output.originalTokenCount }
        : {}),
    });
    return result.backgroundChildrenStopped
      ? `${formatted}\n\n${CONNECTED_COMMAND_CHILD_CLEANUP_NOTICE}`
      : formatted;
  }

  /**
   * `exec_command` with no `shell` runs PowerShell on a Windows machine.
   *
   * The machine's own default there is `cmd.exe` (`ComSpec`), but agents writing
   * commands for Windows write PowerShell, and the rest of this session already
   * treats PowerShell as the Windows dialect (secret splicing forces it). Choosing
   * it here, as direct argv, makes the default the same for every enrolled agent
   * version. An explicit `shell` is always honoured, and internal Channel-A
   * callers (`exec`) keep the machine default they were written for.
   */
  private withExecCommandDefaultShell(args: SelfhostedExecArgs): SelfhostedExecArgs {
    if (args.shell?.trim() || this.hostOs() !== "windows") return args;
    return { ...args, shell: WINDOWS_EXEC_COMMAND_SHELL };
  }

  /**
   * Physical turn-cancellation seam used by the runtime tool fence. Only the
   * op-stream transport has a process-tree cancellation protocol; a legacy
   * runner returns false and the caller remains fail-closed until its exec
   * deadline rather than claiming the machine is quiescent.
   */
  async cancelExecCommand(opId: string): Promise<boolean> {
    // A command still being admitted, or one whose start may yet reach no
    // agent and be admitted again, is never started after this.
    this.commandsStopping.get(opId)?.abort();
    const inFlight = this.inFlightOpStreamClients.get(opId);
    const client = inFlight ?? this.defaultOpStreamClient;
    if (!client) return false;
    await client.cancel(opId);
    return true;
  }

  /** Reconcile the exact retained foreground exec without OpStart or final ACK.
   * Running/unobservable results keep the pinned client for another attempt. */
  async observeExecCommand(opId: string): Promise<RemoteOperationObservation> {
    const client = this.inFlightOpStreamClients.get(opId);
    if (!client) throw new Error("No retained observer is available for this operation");
    const output = this.inFlightOpStreamOutput.get(opId);
    if (!output) throw new Error("No retained output custody is available for this operation");
    return await this.observeExecCommandWithClient(opId, client, output);
  }

  private async observeExecCommandWithClient(
    opId: string,
    client: OpStreamExecClient,
    output: RetainedOpStreamOutput,
  ): Promise<RemoteOperationObservation> {
    if (output.completed?.status === "completed") return output.completed;
    // Batches arrive while the read runs; keep them only once it succeeds, so
    // a rejected read (for example a digest mismatch) leaves nothing behind.
    const staged: OpStreamOutputFrame[] = [];
    const observed = await client.readExisting(opId, 250, async (frames) => {
      for (const frame of frames) staged.push(frame);
    });
    // A read after an earlier successful one may replay from the start, so
    // each stream keeps a frame only once, by its sequence.
    for (const frame of staged) {
      const sequence = BigInt(frame.sequence);
      if (sequence <= output.applied[frame.stream]) continue;
      output.applied[frame.stream] = sequence;
      output[frame.stream].push(frame.chunk);
    }
    if (observed.status === "running") {
      return {
        status: "running",
        result: {
          stdout: output.stdout.join(""),
          stderr: output.stderr.join(""),
          exitCode: null,
        },
      };
    }
    const result = execResultToChannelA(observed.outcome.response, this.effectiveExecDeadlineMs);
    const completed: RemoteOperationObservation = {
      status: "completed",
      result: {
        ...result,
        stdout: output.stdout.join(""),
        stderr: output.stderr.join(""),
        output: output.stdout.join(""),
      },
      ...(observed.outcome.failure
        ? { failure: runnerFailureToControlError(observed.outcome.failure) }
        : {}),
    };
    output.completed = completed;
    if (this.inFlightOpStreamClients.get(opId) === client) {
      this.inFlightOpStreamClients.delete(opId);
      this.inFlightOpStreamOutput.delete(opId);
    }
    return completed;
  }
}

/**
 * A live selfhosted session — the structural `SandboxSessionLike` surface over a
 * `ControlRpc`. Mirrors Modal's session shape so Channel-A and viewer surfaces
 * consume it unchanged.
 */
export class SelfhostedSession extends SelfhostedCommands {
  /** SDK shell capability never calls this (gated on `supportsPty()` which is
   *  false), but the surface advertises it. Selfhosted exec has no interactive PTY
   *  session over the structured RPC, so a stdin write is unsupported. */
  supportsPty(): boolean {
    return false;
  }

  /** Ensure the loopback browser controller sidecar owned by this connected
   * machine. The authority scope is supplied by the caller and remains local. */
  async ensureBrowserControl(
    request: BrowserControlEnsureRequest,
  ): Promise<BrowserControlEnsureResponse> {
    const result = await this.call({
      $case: "browserControlEnsure",
      browserControlEnsure: request,
    });
    if (result.$case !== "browserControlEnsure") {
      throw new Error(`selfhosted ensureBrowserControl: unexpected result ${result.$case}`);
    }
    return result.browserControlEnsure;
  }

  /** Send one request to the agent-owned controller of an exact authority
   * scope, served inside the runner over loopback without starting a process.
   * `unsupported` means this connection's runner does not serve it and nothing
   * was sent. `controller_absent` means no controller for that scope and
   * generation accepted the request, so it was not delivered and the caller may
   * ensure the controller and send again. A body too large for one reply is
   * drained from the runner's spool; the request is never repeated. */
  async browserControlHttp(request: BrowserControlHttpCall): Promise<BrowserControlHttpOutcome> {
    const admission = await this.admitOperation(false, request.noWake);
    if (!admission.browserControlHttpSupported) return { kind: "unsupported" };
    // The runner bounds the request by timeoutMs; allow the reply to arrive.
    const rpcTimeoutMs = request.timeoutMs + BROWSER_CONTROL_HTTP_REPLY_GRACE_MS;
    let result: NonNullable<ControlResponse["result"]>;
    try {
      result = await this.call(
        {
          $case: "browserControlHttp",
          browserControlHttp: {
            scopeId: request.scopeId,
            scopeGeneration: request.scopeGeneration,
            method: request.method,
            path: request.path,
            bearerToken: request.bearerToken,
            body: request.body ?? new Uint8Array(),
            hasBody: request.body !== undefined,
            timeoutMs: request.timeoutMs,
            maxResponseBytes: String(request.maxResponseBytes),
          },
        },
        rpcTimeoutMs,
        admission,
      );
    } catch (error) {
      if (
        error instanceof SelfhostedControlError &&
        error.code === ErrorCode.ERROR_CODE_NOT_FOUND
      ) {
        return { kind: "controller_absent" };
      }
      throw error;
    }
    if (result.$case !== "browserControlHttp") {
      throw new Error(`selfhosted browserControlHttp: unexpected result ${result.$case}`);
    }
    const response = result.browserControlHttp;
    const totalBytes = Number(response.totalBytes);
    if (
      !Number.isSafeInteger(totalBytes) ||
      totalBytes < response.body.byteLength ||
      totalBytes > request.maxResponseBytes
    ) {
      throw new Error("selfhosted browserControlHttp: response length is invalid");
    }
    let body = response.body;
    if (response.spoolId) {
      const complete = new Uint8Array(totalBytes);
      complete.set(response.body, 0);
      let offset = response.body.byteLength;
      for (;;) {
        const read = await this.call(
          {
            $case: "browserControlHttpRead",
            browserControlHttpRead: { spoolId: response.spoolId, offset: String(offset) },
          },
          this.timeoutMs,
          admission,
        );
        if (read.$case !== "browserControlHttpRead") {
          throw new Error(`selfhosted browserControlHttpRead: unexpected result ${read.$case}`);
        }
        const part = read.browserControlHttpRead;
        if (offset + part.data.byteLength > totalBytes) {
          throw new Error("selfhosted browserControlHttpRead: response exceeds its length");
        }
        complete.set(part.data, offset);
        offset += part.data.byteLength;
        if (part.done) break;
        if (part.data.byteLength === 0) {
          throw new Error("selfhosted browserControlHttpRead: spool made no progress");
        }
      }
      if (offset !== totalBytes) {
        throw new Error("selfhosted browserControlHttpRead: response is incomplete");
      }
      body = complete;
    } else if (response.body.byteLength !== totalBytes) {
      throw new Error("selfhosted browserControlHttp: response is incomplete");
    }
    const headers = new Map<string, string>();
    for (const header of response.headers) headers.set(header.name.toLowerCase(), header.value);
    return { kind: "response", status: response.status, headers, body };
  }

  /** Open one browser-native frame producer and return its canonical relay
   * endpoint. This does not route through `resolveExposedPort`: that legacy
   * method allocates PTY/desktop resources based on fixed ports, while this op
   * returns the exact fresh browser StreamChannel allocated by the agent. */
  async openBrowserFrames(
    request: BrowserFramesOpenRequest,
  ): Promise<{ channel: StreamChannel; endpoint: ExposedPortEndpoint }> {
    const result = await this.call({
      $case: "browserFramesOpen",
      browserFramesOpen: request,
    });
    if (result.$case !== "browserFramesOpen" || !result.browserFramesOpen.channel) {
      throw new Error(`selfhosted openBrowserFrames: unexpected result ${result.$case}`);
    }
    const channel = result.browserFramesOpen.channel;
    return { channel, endpoint: this.relayEndpoint(channel) };
  }

  /** Open one ComputerSession frame producer through the same relay fabric. */
  async openComputerFrames(
    request: ComputerFramesOpenRequest,
  ): Promise<{ channel: StreamChannel; endpoint: ExposedPortEndpoint }> {
    const result = await this.call({
      $case: "computerFramesOpen",
      computerFramesOpen: request,
    });
    if (result.$case !== "computerFramesOpen" || !result.computerFramesOpen.channel) {
      throw new Error(`selfhosted openComputerFrames: unexpected result ${result.$case}`);
    }
    const channel = result.computerFramesOpen.channel;
    return { channel, endpoint: this.relayEndpoint(channel) };
  }

  /** A cheap liveness probe — request a Ping on the subject; returns true iff a
   *  responder answered (no AgentError). Used by `negotiateSelfhostedCapabilities`.
   *  The wire `nonce` is a uint64 (a numeric string), so the default is a random
   *  numeric value — NOT a UUID (which would fail proto uint64 encoding). */
  async ping(nonce = randomNonce()): Promise<boolean> {
    const admission = await this.admitOperation(false);
    const req: ControlRequest = {
      requestId: crypto.randomUUID(),
      epoch: this.epoch,
      resourcePolicy: undefined,
      op: { $case: "ping", ping: { nonce, controlReplayWindowMs: "0" } },
    };
    const res = await this.controlRpc.request(admission.subject, req, {
      timeoutMs: this.timeoutMs,
    });
    return !res.error && res.result?.$case === "ping";
  }

  /**
   * Resolve an exposed port to a relay stream endpoint (the viewer/pty plane).
   * Returns the relay URL SHAPE — `{host:relay, port, tls, query:channel-key}` —
   * after asking the agent to ensure a stream channel for the port. M8b wires the
   * real relay tier (the byte pump) behind THIS seam.
   *
   * THE CHANNEL-KEY QUERY (the M8b relay-dial contract): the relay
   * routes by `{workspaceId, agentId, port, channelId}` — the EXACT `ChannelKey::query` the
   * agent's relay client (`opengeni-agent-stream`) appends when it registers the
   * producer side: `ws=<workspaceId>&agent=<agentId>&port=<port>&channel=<channelId>`.
   * Channel id is routing identity, not a correlation hint, so concurrent PTYs
   * on one connected machine never replace one another. The viewer
   * dials `wss://<relay>/stream?ws=&agent=&port=&channel=` and presents the minted
   * `ogs_` token in-band (NEVER as a URL param) — the relay pairs it with the
   * producer by the routing key.
   */
  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    // Ask the agent to ensure a relay PRODUCER channel exists for the port, using the
    // PORT-APPROPRIATE op. The PTY plane (7681) is INDEPENDENT of the desktop display:
    // route it through `ptyOpen` (which spawns/attaches a PTY and NEVER touches X11),
    // and ONLY the desktop framebuffer plane (6080) through `desktopEnsure` (which
    // hard-requires a live virtual display). Earlier M8b used `desktopEnsure` for
    // EVERY port — that wrongly coupled the terminal to the desktop probe, so a
    // headless (or display-degraded) machine could never get a terminal even though
    // `ptyOpen` would have succeeded. The returned channelId is the relay
    // routing identity; both ops carry a `StreamChannel` on their response.
    let channel: StreamChannel | undefined;
    if (port === DESKTOP_STREAM_PORT) {
      const result = await this.call({
        $case: "desktopEnsure",
        desktopEnsure: { width: 0, height: 0 },
      });
      if (result.$case !== "desktopEnsure") {
        throw new Error(
          `selfhosted resolveExposedPort(${port}): unexpected result ${result.$case}`,
        );
      }
      channel = result.desktopEnsure.channel;
    } else {
      // The PTY plane (7681) + any non-desktop stream port. `command: []` => the
      // user's default login shell; the agent's pty_pump bridges the PTY master to
      // the relay channel. Display-INDEPENDENT — works on a headless machine.
      const result = await this.call({
        $case: "ptyOpen",
        // Open the terminal in the exact host-native root bound to this session.
        ptyOpen: {
          command: [],
          cwd: this.workspaceRoot,
          env: {},
          cols: 0,
          rows: 0,
          term: "xterm-256color",
          scopeId: this.terminalScopeId,
          runAs: "",
        },
      });
      if (result.$case !== "ptyOpen") {
        throw new Error(
          `selfhosted resolveExposedPort(${port}): unexpected result ${result.$case}`,
        );
      }
      channel = result.ptyOpen.channel;
    }
    if (channel) return this.relayEndpoint(channel);
    const channelId = channelKey(this.controlWorkspaceId, this.agentId, port);
    const tls = this.relay.tls ?? true;
    // The routing key the relay pairs producer↔consumer by — IDENTICAL to the
    // agent's `ChannelKey::query`, including the stream-instance channel id.
    const routingQuery =
      `ws=${encodeURIComponent(this.controlWorkspaceId)}` +
      `&agent=${encodeURIComponent(this.agentId)}` +
      `&port=${port}` +
      `&channel=${encodeURIComponent(channelId)}`;
    return {
      host: this.relay.host,
      port: this.relay.port ?? (tls ? 443 : 80),
      tls,
      // The relay's wss route (`/stream`); buildStreamUrl honors `path`.
      path: this.relay.path ?? SELFHOSTED_RELAY_STREAM_PATH,
      query: routingQuery,
      relayChannel: { workspaceId: this.controlWorkspaceId, agentId: this.agentId, channelId },
    };
  }

  private relayEndpoint(channel: StreamChannel): ExposedPortEndpoint {
    // The viewer token is minted for this channel, so it must be this machine's
    // own: enrolled in the workspace it is addressed in, under its own id.
    if (channel.workspaceId !== this.controlWorkspaceId || channel.agentId !== this.agentId) {
      throw new Error("selfhosted stream channel does not belong to this machine");
    }
    const tls = this.relay.tls ?? true;
    const routingQuery =
      `ws=${encodeURIComponent(channel.workspaceId)}` +
      `&agent=${encodeURIComponent(channel.agentId)}` +
      `&port=${channel.port}` +
      `&channel=${encodeURIComponent(channel.channelId)}` +
      (channel.relayRoute ? `&route=${encodeURIComponent(channel.relayRoute)}` : "");
    return {
      host: this.relay.host,
      port: this.relay.port ?? (tls ? 443 : 80),
      tls,
      path: this.relay.path ?? SELFHOSTED_RELAY_STREAM_PATH,
      query: routingQuery,
      protocol: kindToProtocol(channel.kind),
      relayChannel: {
        workspaceId: channel.workspaceId,
        agentId: channel.agentId,
        channelId: channel.channelId,
      },
    };
  }

  /** Round-trip the persistable state — `{agentId}` ONLY (resume = re-address). */
  async serializeSessionState(): Promise<SelfhostedSessionState> {
    return { agentId: this.agentId };
  }
}

function isZeroFrameTerminalOperation(status: OpStatus, opId: string): boolean {
  const exit = status.exit;
  if (
    status.state !== OpState.OP_STATE_COMPLETE ||
    status.lostReason !== OpLostReason.OP_LOST_REASON_UNSPECIFIED ||
    !exit
  )
    return false;
  // A cancel-before-start tombstone has no handles, frames or output totals.
  if (isOpTombstone(status, opId)) return true;
  // Failed spawn records have handles but no stored frame (watermark zero).
  // A process may briefly have existed before spawn cleanup killed it; this
  // proves terminal custody, not that the command had no effects.
  return (
    status.nextSeq === "1" &&
    !exit.cancelled &&
    !exit.timedOut &&
    Boolean(exit.failureCode) &&
    exit.totals.stdout === "0" &&
    exit.totals.stderr === "0"
  );
}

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
  private readonly runAsSupported: boolean | undefined;
  private readonly githubGatewayProxySupported: boolean | undefined;
  private readonly resolveOperationAdmission:
    | (() => Promise<SelfhostedOperationAdmission | null>)
    | undefined;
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
    runAsSupported?: boolean;
    githubGatewayProxySupported?: boolean;
    resolveOperationAdmission?: () => Promise<SelfhostedOperationAdmission | null>;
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
    this.runAsSupported = opts.runAsSupported;
    this.githubGatewayProxySupported = opts.githubGatewayProxySupported;
    this.resolveOperationAdmission = opts.resolveOperationAdmission;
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
      runAsSupported: this.runAsSupported === true,
      githubGatewayProxySupported: this.githubGatewayProxySupported === true,
      ...(this.resolveOperationAdmission !== undefined
        ? { resolveOperationAdmission: this.resolveOperationAdmission }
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
  /** Exact live runner capability for per-request run-as. */
  runAsSupported?: boolean;
  /** Exact live runner capability for the per-command GitHub gateway proxy. */
  githubGatewayProxySupported?: boolean;
  /** Live last-boundary operation admission resolver; see SelfhostedSessionDeps. */
  resolveOperationAdmission?: () => Promise<SelfhostedOperationAdmission | null>;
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
    runAsSupported: deps.runAsSupported === true,
    githubGatewayProxySupported: deps.githubGatewayProxySupported === true,
    ...(deps.resolveOperationAdmission !== undefined
      ? { resolveOperationAdmission: deps.resolveOperationAdmission }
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

function safeWireSize(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} is outside the supported range`);
  }
  return parsed;
}

function selfhostedPlacementPrivatePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < `${SELFHOSTED_PLACEMENT_PRIVATE_PREFIX}x`.length ||
    value.length > 4_096 ||
    !value.startsWith(SELFHOSTED_PLACEMENT_PRIVATE_PREFIX) ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new TypeError("selfhosted placement-private path is invalid");
  }
  return value;
}

function joinExecCommandOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter((value) => value.trim().length > 0).join("\n");
}

function execResultToChannelA(res: ExecResponse, execDeadlineMs: number): SelfhostedExecResult {
  const stdout = decoder.decode(res.stdout);
  let stderr = decoder.decode(res.stderr);
  if (res.timedOut && execDeadlineMs > 0) {
    // The agent killed the child at the exec deadline. Surface an actionable hint
    // on STDERR ONLY — stdout is left byte-exact because the structural Channel-A
    // surface parses command stdout (find/stat/git listings); a hint injected there
    // would corrupt those parsers.
    const hint = execDeadlineHint(Math.round(execDeadlineMs / 1000));
    stderr = stderr ? `${stderr}\n${hint}` : hint;
  }
  return {
    output: stdout,
    stdout,
    stderr,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    ...(res.backgroundChildrenStopped ? { backgroundChildrenStopped: true } : {}),
  };
}

/** The same refusal the runner's tombstone gives (`OpTombstonedError`), for a
 *  command cancelled before any agent was sent its start: the agent the
 *  cancel reached may not be the one it would have started on. */
function commandCancelledBeforeStart(): SelfhostedControlError {
  return new SelfhostedControlError({
    message: "The command was cancelled before the machine admitted it.",
    code: ErrorCode.ERROR_CODE_TIMEOUT,
    reason: null,
    retryable: false,
    detail: { cancelled: "true" },
  });
}

/** `work`, unless the command is stopped first. */
async function untilStopped<T>(work: Promise<T>, stopped: AbortSignal): Promise<T> {
  if (stopped.aborted) {
    void work.catch(() => {});
    throw commandCancelledBeforeStart();
  }
  let onAbort: (() => void) | undefined;
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(commandCancelledBeforeStart());
    stopped.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, abort]);
  } finally {
    if (onAbort) stopped.removeEventListener("abort", onAbort);
    void work.catch(() => {});
  }
}

/** Who takes custody of an exec that outlives its bounded wait: nobody (it
 * runs to its end), the session's visible command ledger, or the platform's
 * internal job custody. */
type SelfhostedExecCustody = "terminal" | "session" | "internal";

/** An internal job (a workspace file transfer) needs durable custody to start:
 * it is never run as an exec its request waits on to the end. */
function internalJobCustodyUnavailable(): SelfhostedControlError {
  return new SelfhostedControlError({
    message:
      "This request cannot keep a file transfer running on this machine after it returns, so the transfer was not started.",
    code: ErrorCode.ERROR_CODE_UNSUPPORTED,
    reason: null,
    retryable: false,
  });
}

function execRequiresOpStream(cause?: OpStreamUnavailableError): SelfhostedControlError {
  const runnerUpgrade = cause?.unavailableKind === "runner" || cause === undefined;
  return new SelfhostedControlError({
    message: runnerUpgrade
      ? "This Connected Machine does not advertise the streaming command protocol required for exec. Update and reconnect the machine's agent. The command was not started."
      : "The Connected Machine streaming channel is temporarily unavailable. The platform did not downgrade to an ambiguous request/reply command; the command was not started. Retry after the machine reconnects.",
    code: runnerUpgrade ? ErrorCode.ERROR_CODE_UNSUPPORTED : ErrorCode.ERROR_CODE_STREAM,
    reason: runnerUpgrade ? null : "agent_reconnecting",
    retryable: !runnerUpgrade,
  });
}

function channelKey(workspaceId: string, agentId: string, port: number): string {
  return `${workspaceId}:${agentId}:${port}`;
}

/** Detect an image media type from magic bytes (with a path-extension fallback),
 *  mirroring @openai/agents-core's `sniffImageMediaType` so `viewImage` returns the
 *  SAME media types the SDK would. Returns undefined for an unrecognized format. */
function sniffImageMediaType(bytes: Uint8Array, path: string): string | undefined {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38)
    return "image/gif";
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return "image/webp";
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  )
    return "image/tiff";
  if (looksLikeSvg(bytes)) return "image/svg+xml";
  return mediaTypeFromPath(path);
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  const prefix = decoder
    .decode(bytes.subarray(0, Math.min(bytes.byteLength, 512)))
    .trimStart()
    .toLowerCase();
  return prefix.startsWith("<svg") || /^<\?xml[\s\S]*<svg/u.test(prefix);
}

function mediaTypeFromPath(path: string): string | undefined {
  const p = path?.trim().toLowerCase() ?? "";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".gif")) return "image/gif";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".bmp")) return "image/bmp";
  if (p.endsWith(".tif") || p.endsWith(".tiff")) return "image/tiff";
  if (p.endsWith(".svg") || p.endsWith(".svgz")) return "image/svg+xml";
  return undefined;
}

/** A command's failure before its start was sent anywhere (its admission
 *  timed out waiting for the box's agent, its deadline passed): it says the
 *  command never reached the machine. Stop keeps the runner's tombstone
 *  shape, which does not. */
function neverSentBeforeDispatch(error: unknown): unknown {
  if (
    !(error instanceof SelfhostedControlError) ||
    error.neverSent ||
    error.detail.cancelled === "true"
  ) {
    return error;
  }
  return new SelfhostedControlError({
    message: error.message,
    code: error.code,
    reason: error.reason,
    retryable: error.retryable,
    fenced: error.fenced,
    draining: error.draining,
    agentOffline: error.agentOffline,
    osNotFound: error.osNotFound,
    payloadTooLarge: error.payloadTooLarge,
    neverSent: true,
    connectionReplaced: error.connectionReplaced,
    controlRequestId: error.controlRequestId,
    detail: error.detail,
  });
}

/** The same error with `extra` added to its detail. */
function withDetail(
  error: SelfhostedControlError,
  extra: Record<string, string>,
): SelfhostedControlError {
  return new SelfhostedControlError({
    message: error.message,
    code: error.code,
    reason: error.reason,
    retryable: error.retryable,
    fenced: error.fenced,
    draining: error.draining,
    agentOffline: error.agentOffline,
    osNotFound: error.osNotFound,
    payloadTooLarge: error.payloadTooLarge,
    neverSent: error.neverSent,
    connectionReplaced: error.connectionReplaced,
    controlRequestId: error.controlRequestId,
    detail: { ...error.detail, ...extra },
  });
}

/** How many times an exec whose start reached no agent before its
 *  connection was replaced is admitted again. */
const SELFHOSTED_EXEC_READMISSIONS_MAX = 2;

/** The op stream reports a start that provably reached no agent before the
 *  connection it was admitted to was replaced (every later failure of an op
 *  that may exist is a lost or unknown outcome instead): it never ran. */
function startReachedNoReplacedAgent(error: unknown): error is SelfhostedControlError {
  return error instanceof SelfhostedControlError && error.connectionReplaced && error.neverSent;
}

/** Before an exec is dispatched, nothing of it runs: its preparation ends
 * with `expired()` once the exec's absolute deadline (0: none) has passed. */
async function beforeExecDeadline<T>(
  work: Promise<T>,
  deadlineAt: number,
  expired: () => unknown,
): Promise<T> {
  if (deadlineAt <= 0) return await work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expired()), Math.max(0, deadlineAt - Date.now()));
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    void work.catch(() => {});
  }
}

/** A random uint64-safe numeric nonce (the wire `PingRequest.nonce` is a uint64,
 *  represented as a numeric string by ts-proto). */
/** The machine itself stopped answering (offline, reconnecting past the hold
 * window, or draining), as opposed to an answer that the operation failed. */
function machineStoppedAnswering(error: SelfhostedControlError): boolean {
  const faultClass = selfhostedFaultClass(error);
  return faultClass === "offline" || faultClass === "reconnecting" || faultClass === "draining";
}

function randomNonce(): string {
  // 2^53-safe random integer as a decimal string.
  return String(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
}

function kindToProtocol(kind: StreamKind | undefined): string {
  switch (kind) {
    case StreamKind.STREAM_KIND_PTY:
      return "pty";
    case StreamKind.STREAM_KIND_DESKTOP:
      return "vnc";
    default:
      return "raw";
  }
}
