import type { ChannelASession } from "../../channel-a/types";
import type { DirectFileTransfers } from "../../selfhosted/direct-transfer";
import type { SandboxProviderCommand } from "@opengeni/contracts";
import type { SynchronousCommandRunner } from "../../channel-a/types";
import type { RemoteOperationObservation } from "../../op-correlation";
import type {
  ProviderCommandPersistence,
  ProviderCommandSession,
} from "../../provider-command-session";
import type { ExposedPortEndpoint } from "../../stream-port";
import type { SynchronousCommandPage } from "../../synchronous-command";
import type { DefaultBackendLossResult, RoutingTransitionEvent } from "./errors";
import type {
  RoutingSandboxCaptureWaitObserver,
  RoutingSandboxFirstOperationObserver,
  RoutingSandboxMutationTracker,
  RoutingSandboxOperationObserver,
  RoutingSandboxProviderCallAdmission,
  RoutingSandboxRoutedOperationObserver,
  RoutingSandboxWaitObservation,
} from "./observations";
import type { RetainedProcessPurpose } from "./retained-process-records";

/** The per-session active-sandbox pointer the proxy re-reads on every op. Mirror
 *  of `@opengeni/db`'s `ActiveSandboxPointer` (structural, so the leaf does not
 *  import the DB package). `activeSandboxId === null` == "use the session's own
 *  group sandbox" (the default/backward-compat target). */
export interface ActivePointer {
  activeSandboxId: string | null;
  activeEpoch: number;
  /** The session's working directory — the path/cwd base for a selfhosted backend
   *  (threaded into the SelfhostedSession via the resolver). `null`/absent ⇒ the
   *  default workspace_root behavior. Optional so the default-pointer fallback
   *  (`{ activeSandboxId: null, activeEpoch: 0 }`) the readPointer wiring synthesizes
   *  when no row exists needs no extra field. Only the selfhosted branch reads it;
   *  the modal/default branches ignore it. */
  workingDir?: string | null;
}

/**
 * The structural slice of a backend session the routing proxy forwards to. It is
 * a superset-by-optionality of every backend's surface (Modal's `SandboxSession`
 * AND the `SelfhostedSession`): each method is optional because a heterogeneous
 * target may or may not implement it, and the proxy reflects that at call-time.
 */
export interface RoutableBackendSession extends ProviderCommandSession {
  directFileTransfers?: DirectFileTransfers["directFileTransfers"];
  claimDirectFileTransfer?: DirectFileTransfers["claimDirectFileTransfer"];
  startDirectFileTransfer?: DirectFileTransfers["startDirectFileTransfer"];
  queryDirectFileTransfer?: DirectFileTransfers["queryDirectFileTransfer"];
  cancelDirectFileTransfer?: DirectFileTransfers["cancelDirectFileTransfer"];
  statFile?: ChannelASession["statFile"];
  /** See RoutingSandboxSession.withDirectFileFetches. */
  withDirectFileFetches?<T>(
    work: (transfers: DirectFileTransfers) => Promise<T>,
  ): Promise<{ result: T } | null>;
  getSynchronousCommandOutput?(result: unknown): SynchronousCommandPage | null;
  acknowledgeCommandOutput?(result: string): Promise<void>;
  refreshOwnedCommand?(commandId: string): Promise<boolean>;
  state?: unknown;
  commandCancellationTransport?(): Promise<"remote_operation" | "shell_session">;
  exec?(args: unknown): Promise<unknown>;
  execCommand?(args: unknown): Promise<string>;
  writeStdin?(args: unknown): Promise<string>;
  cancelExecCommand?(opId: string): Promise<boolean>;
  observeExecCommand?(opId: string): Promise<RemoteOperationObservation>;
  cancelPendingExecCommand?(): Promise<void>;
  readFile?(args: unknown): Promise<string | Uint8Array>;
  writeFile?(args: unknown): Promise<unknown>;
  writePlacementPrivate?(args: unknown): Promise<unknown>;
  deletePlacementPrivate?(path: string, runAs?: string): Promise<void>;
  /** Backend-native secret-file cleanup (connected machines); else `rm -rf`. */
  clearSecretFilesForAttempt?(scope?: string): Promise<void>;
  createEditor?(runAs?: string): unknown;
  listDir?(args: unknown, runner?: SynchronousCommandRunner): Promise<unknown>;
  pathExists?(path: string, runAs?: string): Promise<boolean>;
  viewImage?(args: unknown): Promise<unknown>;
  materializeEntry?(args: unknown): Promise<void>;
  /** Provider-owned fixed read-only probe; never an agent command surface. */
  verifyMaterializedPath?(path: string, workdir: string): Promise<void>;
  supportsPty?(): boolean;
  resolveExposedPort?(port: number): Promise<ExposedPortEndpoint>;
  serializeSessionState?(): Promise<unknown>;
  /** Release op-stream replay retention only after the caller has durably
   * accepted the supplied tool results (or all settled results when omitted).
   * Routing proxies aggregate this hook across
   * every Connected Machine backend reached during their lifetime. */
  finalizeOpStreamOps?(toolCallIds?: readonly string[]): Promise<void>;
}

/** The resolved active backend for an epoch: the live session + the sandbox id it
 *  belongs to (`null` == the group sandbox) so a fence-retry can detect a move. */
export interface ResolvedActiveBackend {
  session: RoutableBackendSession;
  /** The sandbox id this backend serves (`null` == the session's group sandbox). */
  sandboxId: string | null;
  /** A bounded provider-backend label (for example "modal" or "selfhosted"). */
  kind: string;
  /** Exact durable home-lease epoch for a persistable provider. Absent for
   * connected-machine and other non-persistable route targets. */
  leaseEpoch?: number;
  /** Exact durable provider identity paired with `leaseEpoch`. This is internal
   * routing metadata only; it is never projected to an agent or public API. */
  providerInstanceId?: string;
  /** Active-pointer epoch observed when this route was resolved. The proxy fills
   * this internally even when a resolver omits it. */
  activeEpoch?: number;
}

/** Durable identity assigned to a provider exec that yielded instead of
 * exiting. The UUID is Opengeni authority; the numeric provider session id is
 * only a locator within the exact copied backend route. */
export type RoutingRetainedProcess = {
  id: string;
  providerSessionId: number;
  providerCommand?: SandboxProviderCommand;
};

/** A yielded process was durably promoted, but the mutable authority checked
 * after that commit was stale. The provider output must still be rejected;
 * this result carries only the safe process identity needed to drain the exact
 * original backend without replaying the mutation. */
export type RoutingMutationSettlementResult = {
  status: "retained_process_durable_output_rejected";
  retainedProcess: RoutingRetainedProcess;
};

/** Exact copied route identity required to reconstruct an already-durable
 * retained process after the request/runtime object that opened it is gone.
 * The live session is deliberately not caller-supplied: adoption may bind only
 * to this proxy's construction-time default backend, so it cannot resolve or
 * follow the current active pointer. */
export type RoutingRetainedProcessAdoption = {
  process: RoutingRetainedProcess;
  backend: {
    sandboxId: string | null;
    leaseEpoch?: number;
    providerInstanceId?: string;
    activeEpoch: number;
  };
};

export type RoutingRetainedProcessTerminalProof =
  | { outcome: "exited"; exitCode: number; reason: "provider_exit_banner" }
  | { outcome: "lost"; exitCode: null; reason: "provider_session_lost_banner" };

export type RoutingCommandDispatchOptions = {
  /** Call-scoped proof that THIS command's ordinary admission rejected before
   * its provider invocation. Receives the unchanged rejection, never a rendered
   * error or post-dispatch fault. Does not release any durable writer. */
  onMutationAdmissionRefused?: (error: unknown) => void;
  /** Shell lines run before the command only when it lands on a managed box,
   * never on a Connected Machine. The route is the one the command is actually
   * dispatched to, so a mid-turn move between the two is honoured. */
  managedBackendCommandPrefix?: readonly string[];
};

/**
 * Present (true) on a session whose `exec`/`execCommand` accept
 * {@link RoutingCommandDispatchOptions} as their second argument. Session
 * decorators forward unknown properties, so a decorator further out still
 * finds it.
 */
export const ROUTING_COMMAND_DISPATCH_OPTIONS = Symbol.for(
  "opengeni.routing.commandDispatchOptions",
);

/** Prepend the managed-only lines when the dispatch target is a managed box. */
export function withManagedBackendCommandPrefix(
  args: unknown,
  backend: ResolvedActiveBackend,
  prefix: readonly string[] | undefined,
): unknown {
  if (!prefix?.length || backend.kind === "selfhosted") return args;
  if (typeof args !== "object" || args === null) return args;
  const cmd = (args as { cmd?: unknown }).cmd;
  if (typeof cmd !== "string") return args;
  return { ...(args as Record<string, unknown>), cmd: [...prefix, cmd].join("\n") };
}

export interface RoutingSandboxSessionDeps {
  providerCommandHandle?: (admission: unknown) => number | undefined;
  providerSupervisionReady?: () => Promise<boolean>;
  providerCommandPersistence?: (process: RoutingRetainedProcess) => ProviderCommandPersistence;
  /**
   * The DEFAULT backend resolved at construction time (the same shape `resolve()`
   * caches as `lastResolved`). This seeds `session.state` BEFORE the first op so a
   * consumer that reads `session.state.manifest` at turn START — the @openai/agents
   * SDK does, before any tool runs — sees the real default backend's state object
   * (and writes to `session.state.manifest = …` land on it by reference), instead
   * of an empty `{}` that crashes serializeManifestEnvironment /
   * validateProvidedSessionManifestUpdate. The default-pointer case
   * (`activeSandboxId === null`) resolves synchronously to this same backend, so
   * seeding it here is byte-identical to what the first `resolve()` would produce.
   */
  defaultResolved?: ResolvedActiveBackend;
  /** API-direct requests resolve one active route and retain it for the complete
   * request. Worker turns omit this so an explicit mid-turn swap remains visible
   * to the next tool call. */
  bindActiveRouteOnFirstResolve?: boolean;
  /** Re-read the per-session active pointer. Called on EVERY op (the per-call
   *  re-resolve that makes a mid-turn swap visible to the next tool call). */
  readPointer(): Promise<ActivePointer>;
  /**
   * Resolve the active backend session for a pointer. The proxy memoizes the
   * result by `activeEpoch`, so this is called at most once per epoch (per op the
   * pointer is re-read, but the heavy resolve only re-runs when the epoch moved).
   * For `pointer.activeSandboxId === null` this returns the default/group backend
   * (typically the already-established turn box); for a non-null target it builds
   * the target backend (a sibling Modal box or a selfhosted machine session).
   */
  resolveActiveBackend(pointer: ActivePointer): Promise<ResolvedActiveBackend>;
  /** Max fence/stale retries within a single op before surfacing the error.
   *  Defaults to 3 — enough to absorb a couple of concurrent swaps, bounded so a
   *  swap-storm cannot loop forever. */
  maxFenceRetries?: number;
  /** Optional structured-log sink for swap/fence transitions (diagnostics). */
  onTransition?: (event: RoutingTransitionEvent) => void;
  /** Observe one physical provider-session method invocation. The callback is
   * diagnostic only: callback failures are isolated and can never change the
   * provider result or durable mutation-settlement ordering. */
  onOperation?: RoutingSandboxOperationObserver;
  /** Admit one physical provider-session call before it starts. It may wait
   * (backoff) or refuse the call by throwing, which the caller sees as the
   * operation's error; the provider is not called then. The returned callback
   * receives the call's outcome. A direct request uses it to bound its
   * provider failures and its overall run time. `backoff: false` marks a call
   * made while a durable mutation admission is open, which must not wait
   * there (it may still be refused). */
  admitProviderCall?: RoutingSandboxProviderCallAdmission;
  /** Wraps each workspace-mutating dispatch, from its durable admission
   * through its provider call to its settlement. A direct request uses it to
   * know when no admitted write is still in flight before it releases its
   * holder (which settles open admissions as rejected). */
  trackWorkspaceMutation?: RoutingSandboxMutationTracker;
  /** Capture gates are not physical provider calls; observe every wait separately. */
  onCaptureWait?: RoutingSandboxCaptureWaitObserver;
  /** Observe the first complete routed operation and only the subphases that
   * actually ran. Child durations are exclusive; capture waits are removed
   * from their enclosing admission/provider spans. */
  onFirstOperation?: RoutingSandboxFirstOperationObserver;
  /** Observe every complete routed operation (including retained-process
   * stdin and reads) with the same exclusive subphases, measured from
   * dispatch (including provider-call admission and mutation tracking) to
   * settlement, with the backend it ran on. Diagnostics only. */
  onRoutedOperation?: RoutingSandboxRoutedOperationObserver;
  /** Admit a filesystem-writing operation after resolving its exact route but
   * before invoking the provider. A rejection fails closed and is deliberately
   * outside provider fence-retry/error handling, so it can never replay the op
   * against a rival backend. */
  beforeMutation?: (input: {
    op: string;
    backend: ResolvedActiveBackend;
    onCaptureWait?: (observation: RoutingSandboxWaitObservation) => void;
  }) => Promise<unknown>;
  /** Mark a mutation physically settled after its provider promise resolves OR
   * rejects. A resolved result is also revalidated against the same durable
   * route and attempt fence before its output is accepted. Settlement rejection
   * leaves a fail-closed blocker and the mutation must never be replayed. */
  afterMutation?: (input: {
    op: string;
    backend: ResolvedActiveBackend;
    admission: unknown;
    outcome: "resolved" | "rejected" | "outcome_unknown";
    /** Provider result for a resolved call. Absent when Start is unknown. */
    result?: unknown;
    /** Exact candidate for a yielded process or a client-chosen unknown Start.
     * Unknown Start settlement retains this writer; it does not prove exit. */
    retainedProcess?: RoutingRetainedProcess;
    /** Inline Channel-A filesystem execution and workspace file transfer jobs
     * are retained for exact settlement, but are not model-visible session
     * background commands. */
    retainedProcessPurpose?: RetainedProcessPurpose;
    /** For a workspace import job: the partial file it writes in the
     * workspace, which the reconciler removes if the job is lost with its
     * private directory (absolute path in the box). */
    transferPartialPath?: string;
  }) => Promise<void | RoutingMutationSettlementResult>;
  /** Admit one model/user-visible stdin mutation under the already-durable
   * retained process authority. Control polling and helper execs never call it. */
  beforeProcessMutation?: (input: {
    op: string;
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
  }) => Promise<unknown>;
  /** Physically settle one process-scoped stdin admission. */
  afterProcessMutation?: (input: {
    op: string;
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
    admission: unknown;
    outcome: "resolved" | "rejected";
    result?: unknown;
  }) => Promise<void>;
  /** Close the durable parent admission/process holder only after exact exit or
   * matching provider-loss proof. Tracking is removed only after this resolves. */
  settleProcess?: (input: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
    proof: RoutingRetainedProcessTerminalProof;
  }) => Promise<void>;
  /** Read terminal truth for this exact copied process/backend. Missing rows,
   * failed observations and active rows must never count as physical proof. */
  isProcessSettled?: (input: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
  }) => Promise<boolean>;
  /** A terminal result is being returned to the model, not merely drained by
   * control/reaper work. Never invoke this for a running receipt. */
  observeProcessTerminal?: (input: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
  }) => Promise<void>;
  /** Persist consumed provider output with the durable process UUID, including
   * chunks consumed by control drains. Capture is not completion observation. */
  captureProcessOutput?: (input: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
    chunkId: string;
    chunk: string;
    stream: "stdout" | "stderr";
    streamFidelity: "separate" | "merged";
  }) => Promise<void>;
  /** Transfer an already-durable retained process to session background
   * ownership immediately before its running receipt becomes model-visible. */
  adoptProcessAsBackgroundCommand?: (input: {
    backend: ResolvedActiveBackend;
    process: RoutingRetainedProcess;
    command?: string | undefined;
    /** Turn shell marker path of an unsupervised command (see
     * processGroupStopCommand); absent for supervised commands. */
    processGroupMarker?: string | undefined;
  }) => Promise<void>;
  /** Find the durable identity of a session background command this session
   * owns, by the provider handle an earlier turn returned to the model. Only a
   * running command on the exact home backend may be returned; anything else
   * (unknown, settled, another backend or route) is null. */
  findSessionProcess?: (
    providerSessionId: number,
  ) => Promise<RoutingRetainedProcessAdoption | null>;
  /** Called only when an operation against the default/home backend throws a
   * non-fence error. Wiring may classify definitive provider disappearance and
   * atomically retire the exact lease epoch. Returning a result makes dispatch
   * throw a typed recovery-required error WITHOUT replaying the operation (the
   * original mutation may have reached the provider). */
  onDefaultBackendError?: (input: {
    op: string;
    error: unknown;
    kind: string;
    backend: ResolvedActiveBackend;
  }) => Promise<DefaultBackendLossResult | null>;
}

export function eligibleForSupervision(args: unknown): boolean {
  return Boolean(
    args &&
    typeof args === "object" &&
    !(args as { tty?: boolean }).tty &&
    !(args as { runAs?: string }).runAs,
  );
}
