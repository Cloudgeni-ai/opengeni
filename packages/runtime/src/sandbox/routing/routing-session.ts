// `RoutingSandboxSession` — the per-session hot-swap routing proxy (M7).
//
// THE load-bearing SDK finding: when a box is injected
// NON-OWNED into a turn (`ownedSandbox.session`), the agent SDK's sandbox
// capabilities bind to that ONE session OBJECT ONCE and call ITS methods
// (`exec`/`execCommand`/`readFile`/`listDir`/`resolveExposedPort`/…) per tool
// call WITHOUT re-resolving the session. So to make the active sandbox flippable
// mid-turn we cannot swap the object the SDK holds — we must give the SDK ONE
// STABLE session-shaped object that, on EACH method call, re-reads the
// per-session active pointer `(active_sandbox_id, active_epoch)` and DISPATCHES
// to the CURRENTLY-active backend session (Modal or selfhosted).
//
// The contract:
//   - ONE stable object implementing the `SandboxSessionLike` structural surface.
//   - On EVERY op, re-read `(activeSandboxId, activeEpoch)` via `readPointer`.
//   - Cache the resolved backend session keyed by `activeEpoch`; when the epoch
//     changes mid-turn (a swap bumped it), re-resolve so the NEXT op hits the new
//     backend. Single active at a time (NOT parallel multi-attach).
//   - An in-flight op fenced by a STALE `active_epoch` (the backend rejects with a
//     fence error, OR the pointer moved under us between read and dispatch)
//     RETRIES against the new active sandbox — reusing the existing fenced-retry
//     role. Bounded retries so a pathological swap-storm can't loop forever.
//
// This module is agent-loop-free (it lives in the sandbox leaf). It depends ONLY
// on injected closures (`readPointer` + `resolveActiveBackend`), so the API
// (`withChannelA`) and the worker (`resumeBoxForTurn`/the turn) wire it to the
// real `readActiveSandbox` DAO + a backend resolver without coupling the leaf to
// `@opengeni/db`.

import { AsyncLocalStorage } from "node:async_hooks";
import { noteRoutedCallRouteResolved, resolveRoutedCallRoute } from "./routed-call-scope";
import { SANDBOX_ROUTED_OPERATION_PHASES } from "@opengeni/observability";
import {
  openRoutedSandboxOperation,
  type RoutedSandboxOperationTiming,
  type ToolCallSandboxPhase,
} from "./tool-call-sandbox-timing";
import type { ExposedPortEndpoint } from "../stream-port";
import {
  ModalCommandStartPreDispatchUnavailableError,
  ModalCommandStartNotDispatchedError,
} from "../providers/modal-command-router-wire";
import { isDeepStrictEqual } from "node:util";
import {
  withProviderCommandHandle,
  admittedProviderCommandHandle,
  withoutProviderCommandHandle,
  withCommandSupervisionReady,
  withSupervisedLaunchReservation,
  ProviderCommandStartRejectedError,
  ProviderCommandStartOutcomeUnknownError,
  ProviderCommandInputOutcomeUnknownError,
  ProviderCommandObservationUnavailableError,
  type ProviderCommandPersistence,
  type ProviderCommandSession,
  type ProviderCommandOutput,
} from "../provider-command-session";
import type { SandboxProviderCommand } from "@opengeni/contracts";
import { hasTypedExecHandleLoss, parseExecResponseBanner } from "../exec-banner";
import { durableProcessLostResult, hasDurableShellProcesses } from "../durable-shell-process";
import { sandboxBackendForSdkBackendId } from "../select";
import {
  SandboxMaterializationVerificationError,
  materializationVerificationDiagnostic,
  retainMaterializationVerificationDiagnostic,
  type MaterializationFailureReason,
} from "../materialization-verification-error";
import { CAPABILITY_DESCRIPTORS, type SandboxBackend } from "@opengeni/contracts";
import { SelfhostedControlError } from "../selfhosted/control-rpc";
import {
  connectedMachineWorkspaceRootsEqual,
  isConnectedMachineAbsolutePath,
  resolveConnectedMachinePath,
} from "../selfhosted/workspace-path";
import { renderSelfhostedFault, selfhostedFaultContext } from "../selfhosted/fault-rendering";
import {
  ChannelAPartialMutationError,
  ChannelAUnavailableError,
  isExecSessionLostBanner,
  SandboxChannelAService,
  stripExecBanner,
} from "../channel-a";
import type {
  ChannelAExecArgs,
  ChannelAExecResult,
  ChannelARoutedWorkspaceImportBatchRequest,
  ChannelARoutedWorkspaceImportRequest,
  ChannelASession,
  WorkspaceFileImportReceipt,
  WorkspaceTransferRunning,
  WorkspaceTransferJobOptions,
  SynchronousCommandRunner,
} from "../channel-a";
import {
  executeSynchronousCommand,
  SynchronousCommandOutcomeUnknownError,
  type SynchronousCommandResult,
  type SynchronousCommandPage,
} from "../synchronous-command";
import {
  withNativeSynchronousCommandCollection,
  withoutNativeSynchronousCommandCollection,
  releaseNativeSynchronousCommandOutput,
  isNativeSynchronousCommandHandle,
  shareNativeSynchronousCollection,
} from "../native-synchronous-collection";
import { observeSynchronousCommand, synchronousCommandPage } from "../synchronous-command";
import { parseExecBannerExitCode, parseExecBannerSessionId } from "../exec-banner";
import {
  notifyRemoteOperationTransportSelected,
  type RemoteOperationObservation,
} from "../op-correlation";
import { withSandboxProviderOperation } from "../provider-operation-gate";
import {
  boundedStdinReadLimitSeconds,
  boundedStdinReadToFile,
  stdinStagingDirectory,
} from "../bounded-stdin-read";
import { isCallerPathRejection, isReadOnlyPathProbeMiss } from "../operation-purpose";
import {
  clearSecretFilesCommand,
  secretEnvFileContent,
  secretEnvFilePath,
  carryHasReferences,
  profileEnvironmentOf,
  runWithSecretCarryForRewrittenCommand,
  secretExecCarryFor,
  secretExecEnvironment,
  spliceCarry,
  withSecretEnvFilePrefix,
  withSecretStdin,
  type SecretFileWriter,
} from "../secret-delivery";
import { hasModalCommandStartOutcomeUnknownBoundary } from "../providers/modal-command-start-errors";
import { errorMessage } from "@opengeni/contracts/values";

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
function withManagedBackendCommandPrefix(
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

function eligibleForSupervision(args: unknown): boolean {
  return Boolean(
    args &&
    typeof args === "object" &&
    !(args as { tty?: boolean }).tty &&
    !(args as { runAs?: string }).runAs,
  );
}

export type RoutingSandboxOperationObservation = {
  backend: string;
  op: string;
  /** `not_found` is a read-only probe's definite path miss; `rejected` is a
   * caller-supplied path the SDK refused before any provider work. Neither is
   * a provider failure. */
  outcome: "ok" | "not_found" | "rejected" | "failed";
  durationMs: number;
  materializationFailureReason?: MaterializationFailureReason;
};

export type RoutingSandboxOperationObserver = (
  observation: RoutingSandboxOperationObservation,
) => void;

/** Settles one admitted provider call. `not_dispatched` means the call never
 * reached the provider (it was admitted, then stopped before dispatch).
 * `start`, when present, marks the moment the call is actually dispatched,
 * once the provider gate is open; it throws to refuse a call whose request
 * was stopped after its admission (while its durable admission was written,
 * or while it waited behind a capture). `signal`, when present, aborts when
 * the request stops: a call still waiting for the provider gate then stops
 * waiting and is settled `not_dispatched`. */
export type RoutingSandboxProviderCallSettle = ((
  outcome: RoutingSandboxOperationObservation["outcome"] | "not_dispatched",
) => void) & { start?: () => void; signal?: AbortSignal };

/** See `RoutingSandboxSessionDeps.admitProviderCall`. */
export type RoutingSandboxProviderCallAdmission = (
  op: string,
  options?: { backoff?: boolean },
) => Promise<RoutingSandboxProviderCallSettle>;

/** A provider-call admission taken before durable mutation admission, so its
 * backoff or refusal never holds an open admission row. The first provider
 * call of the dispatch takes it; later attempts are admitted normally. */
type EarlyProviderCallAdmission = { take(): RoutingSandboxProviderCallSettle | undefined };

/** See `RoutingSandboxSessionDeps.trackWorkspaceMutation`. */
export type RoutingSandboxMutationTracker = <T>(work: () => Promise<T>) => Promise<T>;

export type RoutingSandboxCaptureWaitObserver = (observation: {
  backend: string;
  op: string;
  outcome: "ok" | "failed";
  durationMs: number;
  captureWaitStage: "admission" | "provider";
}) => void;

export type RoutingSandboxPhaseOutcome = "completed" | "failed";

export type RoutingSandboxWaitObservation = {
  durationMs: number;
  outcome: RoutingSandboxPhaseOutcome;
};

export type RoutingSandboxFirstOperationPhase =
  | "resolution"
  | "mutationAdmission"
  | "providerOperation"
  | "mutationSettlement"
  | "snapshotWait";

export type RoutingSandboxFirstOperationPhaseObservation = {
  durationMs: number;
  outcome: RoutingSandboxPhaseOutcome;
};

export type RoutingSandboxFirstOperationObservation = {
  op: string;
  outcome: RoutingSandboxPhaseOutcome;
  durationMs: number;
  phases: Partial<
    Record<RoutingSandboxFirstOperationPhase, RoutingSandboxFirstOperationPhaseObservation>
  >;
};

export type RoutingSandboxFirstOperationObserver = (
  observation: RoutingSandboxFirstOperationObservation,
) => void;

export type RoutingSandboxRoutedOperationObservation = RoutingSandboxFirstOperationObservation & {
  /** The backend kind the operation resolved to, when it got that far. */
  backend?: string;
};

export type RoutingSandboxRoutedOperationObserver = (
  observation: RoutingSandboxRoutedOperationObservation,
) => void;

type RoutingSandboxFirstOperationTiming = Pick<
  RoutingSandboxFirstOperationObservation,
  "phases"
> & {
  backend?: string;
};

const TOOL_CALL_SANDBOX_PHASE: Record<
  RoutingSandboxFirstOperationPhase,
  Exclude<ToolCallSandboxPhase, "other">
> = SANDBOX_ROUTED_OPERATION_PHASES;

/** Time `fn` as one phase of a timed operation; untimed, just run it. */
async function timedOperationPhase<T>(
  timing: RoutingSandboxFirstOperationTiming | undefined,
  phase: RoutingSandboxFirstOperationPhase,
  fn: () => Promise<T>,
): Promise<T> {
  if (!timing) return await fn();
  const startedAt = performance.now();
  let outcome: RoutingSandboxPhaseOutcome = "failed";
  try {
    const result = await fn();
    outcome = "completed";
    return result;
  } finally {
    recordFirstOperationPhase(timing, phase, performance.now() - startedAt, outcome);
  }
}

function recordFirstOperationPhase(
  timing: RoutingSandboxFirstOperationTiming | undefined,
  phase: RoutingSandboxFirstOperationPhase,
  durationMs: number,
  outcome: RoutingSandboxPhaseOutcome,
): void {
  if (!timing) return;
  const prior = timing.phases[phase];
  timing.phases[phase] = {
    durationMs: Math.max(0, durationMs) + (prior?.durationMs ?? 0),
    // A retried phase reports the final attempt's outcome while retaining all
    // attempt time. A terminal failure cannot be hidden by an earlier success.
    outcome,
  };
}

export type DefaultBackendLossResult = {
  leaseEpoch: number;
  recovery: "pending" | "degraded" | "unrecoverable" | "superseded";
};

export interface RoutingTransitionEvent {
  type: "resolved" | "fenced-retry" | "epoch-changed";
  fromEpoch: number;
  toEpoch: number;
  sandboxId: string | null;
  kind: string;
}

/** Thrown when the active backend does not implement the requested op (a
 *  heterogeneous target whose surface lacks the method the caller reached for). */
export class RoutingUnsupportedError extends Error {
  readonly name = "RoutingUnsupportedError";
  constructor(op: string, kind: string) {
    super(`the active sandbox (${kind}) does not support "${op}"`);
  }
}

export class RoutingBackendRecoveryRequiredError extends Error {
  readonly name = "RoutingBackendRecoveryRequiredError";
  readonly retryable: boolean;

  constructor(
    public readonly op: string,
    public readonly leaseEpoch: number,
    public readonly recovery: DefaultBackendLossResult["recovery"],
  ) {
    super(
      `sandbox backend disappeared during ${op}; recovery is ${recovery} at epoch ${leaseEpoch}`,
    );
    this.retryable = recovery === "pending" || recovery === "superseded";
  }
}

/** The stable session object was bound to one filesystem root, then the active
 * route resolved to another. Continuing would reinterpret already-built tool
 * paths on a different machine filesystem, so the caller must start a fresh
 * attempt/request against the new route. */
export class RoutingWorkspaceRootChangedError extends Error {
  readonly name = "RoutingWorkspaceRootChangedError";
  readonly retryable = true;

  constructor(
    public readonly expectedWorkspaceRoot: string,
    public readonly actualWorkspaceRoot: string,
  ) {
    super(
      `Active sandbox workspace root changed from "${expectedWorkspaceRoot}" to "${actualWorkspaceRoot}"; continue in a fresh attempt`,
    );
  }
}

/** One API-direct request was bound to an active route, then the pointer moved
 * before a later provider dispatch. The caller must refresh route capabilities
 * rather than letting a canonical path land on a different backend. */
export class RoutingActiveRouteChangedError extends Error {
  readonly name = "RoutingActiveRouteChangedError";
  readonly retryable = true;

  constructor(
    public readonly expected: ActivePointer,
    public readonly actual: ActivePointer,
  ) {
    super("Active sandbox route changed during the request; refresh capabilities and retry");
  }
}

/** A mutating provider call was admitted but could not be settled against the
 * exact route that admitted it. The provider may have applied the effect, so the
 * proxy rejects the output and explicitly forbids an automatic replay. */
export class RoutingMutationOutcomeUnknownError extends Error {
  readonly name = "RoutingMutationOutcomeUnknownError";
  readonly retryable = false;
  readonly retainedProcess: RoutingRetainedProcess | null;

  constructor(
    public readonly op: string,
    message: string,
    options?: { cause?: unknown; retainedProcess?: RoutingRetainedProcess },
  ) {
    super(message, options);
    this.retainedProcess = options?.retainedProcess ?? null;
    const scope = mutationOutputRejection.getStore();
    if (scope && !scope.unknown) scope.unknown = this;
  }
}

/** Set while a dispatch's durable mutation admission is open (its provider
 * work runs). Provider calls admitted inside it (composite imports' nested
 * execs, retries) skip the budget's backoff so no wait holds the row open. */
const openMutationAdmission = new AsyncLocalStorage<true>();

const mutationOutputRejection = new AsyncLocalStorage<{
  error: RoutingMutationOutputRejectedError | null;
  unknown: Error | null;
}>();

/** SDK fallbacks may render caught failures. Retain the actual typed rejection
 * per invocation, stop its later dispatches, and rethrow it after rendering.
 * Nested invocations share the fence; unrelated invocations never inherit it. */
export async function withRoutingMutationOutputRejectionFence<T>(
  invoke: () => Promise<T>,
): Promise<T> {
  if (mutationOutputRejection.getStore()) return await invoke();
  const scope = {
    error: null as RoutingMutationOutputRejectedError | null,
    unknown: null as Error | null,
  };
  return await mutationOutputRejection.run(scope, async () => {
    let result: T;
    try {
      result = await invoke();
    } catch (error) {
      const rejection = scope.unknown ? mutationOutputRejectionFailure(scope, { error }) : null;
      if (rejection) throw rejection;
      throw error;
    }
    const rejection = mutationOutputRejectionFailure(scope);
    if (rejection) throw rejection;
    return result;
  });
}

function mutationOutputRejectionFailure(
  scope: { error: RoutingMutationOutputRejectedError | null; unknown: Error | null } | undefined,
  caught?: { error: unknown },
): Error | null {
  if (!scope?.error) return null;
  // A settled item never proves that a different item or a partial provider
  // batch completed. Keep both original typed errors when the SDK rendered them.
  return scope.unknown
    ? new AggregateError(
        [
          scope.unknown,
          scope.error,
          ...(caught && caught.error !== scope.unknown && caught.error !== scope.error
            ? [caught.error]
            : []),
        ],
        "Sandbox mutation uncertainty remains alongside rejected settled output; no operation was replayed",
        caught ? { cause: caught.error } : undefined,
      )
    : scope.error;
}

function retainTypedMutationUncertainty(error: unknown): void {
  const scope = mutationOutputRejection.getStore();
  if (!scope || scope.unknown) return;
  try {
    if (
      error instanceof RoutingMutationOutcomeUnknownError ||
      error instanceof ProviderCommandStartOutcomeUnknownError ||
      error instanceof ProviderCommandInputOutcomeUnknownError ||
      error instanceof ProviderCommandObservationUnavailableError ||
      hasModalCommandStartOutcomeUnknownBoundary(error)
    ) {
      if (error instanceof Error) scope.unknown = error;
    }
  } catch {
    // A hostile provider graph cannot manufacture a typed boundary.
  }
}

function assertNoCaughtMutationOutputRejection(): void {
  const error = mutationOutputRejectionFailure(mutationOutputRejection.getStore());
  if (error) throw error;
}

/** The exact provider outcome was durably settled, but mutable authority
 * rejected its output. Physical certainty does not permit replay or acceptance. */
export class RoutingMutationOutputRejectedError extends Error {
  readonly name = "RoutingMutationOutputRejectedError";
  readonly code = "sandbox_mutation_output_rejected";
  readonly retryable = false;

  constructor(
    public readonly op: string,
    public readonly reasonCode: string,
    options?: { cause?: unknown },
  ) {
    super(
      `Workspace mutation "${op}" was physically settled, but its output was rejected by ${reasonCode}; the operation was not replayed`,
      options,
    );
    const scope = mutationOutputRejection.getStore();
    if (scope && !scope.error) scope.error = this;
  }
}

export function isRoutingMutationOutputRejectedError(
  error: unknown,
): error is RoutingMutationOutputRejectedError {
  try {
    return error instanceof RoutingMutationOutputRejectedError;
  } catch {
    return false;
  }
}

/** Recognize routed mutation uncertainty without allowing a hostile Proxy's
 * prototype trap to replace the original provider failure. */
export function isRoutingMutationOutcomeUnknownError(
  error: unknown,
): error is RoutingMutationOutcomeUnknownError {
  try {
    return error instanceof RoutingMutationOutcomeUnknownError;
  } catch {
    return false;
  }
}

/** An explicit process-aware operation named a numeric provider locator that
 * is not retained by this routing session. Callers must never fall back to the
 * current active pointer for such an operation. */
export class RoutingRetainedProcessNotFoundError extends Error {
  readonly name = "RoutingRetainedProcessNotFoundError";
  readonly retryable = false;

  constructor(public readonly providerSessionId: number) {
    super(`retained sandbox process ${providerSessionId} is not tracked on its original route`);
  }
}

export function renderRoutingMutationOutcomeUnknownToolResult(
  error: RoutingMutationOutcomeUnknownError,
): string {
  const locator = error.retainedProcess
    ? ` Inspect the exact invocation with write_stdin using session_id ${error.retainedProcess.providerSessionId} and empty chars.`
    : " Inspect state before deciding how to proceed.";
  return `Sandbox operation outcome unknown; the operation was not replayed. Do not blindly retry the command.${locator} Error: ${error}`;
}

type PendingParentPromotion = Parameters<
  NonNullable<RoutingSandboxSessionDeps["afterMutation"]>
>[0];

/** Why an internal retained process runs. `synchronous_filesystem`: an inline
 * filesystem subprocess its request waits for. `workspace_transfer`: a file
 * transfer job that outlives the request that started it. Neither is a
 * model-visible session background command. */
export type RetainedProcessPurpose = "synchronous_filesystem" | "workspace_transfer";

/** What an internal retained process is for, and what its settlement needs
 * to know about it (see `afterMutation`). */
export type RetainedProcessIntent = {
  purpose: RetainedProcessPurpose;
  transferPartialPath?: string;
};

/** The settlement fields of an internal retained process's intent. */
function retainedProcessIntentFields(intent: RetainedProcessIntent | undefined): {
  retainedProcessPurpose?: RetainedProcessPurpose;
  transferPartialPath?: string;
} {
  if (!intent) return {};
  return {
    retainedProcessPurpose: intent.purpose,
    ...(intent.transferPartialPath ? { transferPartialPath: intent.transferPartialPath } : {}),
  };
}

type PendingProcessMutationSettlement = Parameters<
  NonNullable<RoutingSandboxSessionDeps["afterProcessMutation"]>
>[0];

type ProcessReadSnapshot = (
  result: string,
  page: ProviderCommandOutput | null,
  nativePage?: SynchronousCommandPage | null,
) => void;

type SharedProcessRead = {
  result: Promise<string>;
  /** Copied before capture removes the provider's receipt. This grants output
   * to concurrent observers, not another ACK or provider invocation. */
  snapshot?: {
    result: string;
    page: ProviderCommandOutput | null;
    nativePage?: SynchronousCommandPage | null;
  };
};

type RetainedProcessRecord = {
  process: RoutingRetainedProcess;
  backend: ResolvedActiveBackend;
  /** Ephemeral routing intent; never persisted as part of the process identity. */
  retainedProcessIntent?: RetainedProcessIntent;
  durable: boolean;
  pendingParentPromotion: PendingParentPromotion | null;
  pendingMutationSettlement: PendingProcessMutationSettlement | null;
  pendingTerminal: {
    proof: RoutingRetainedProcessTerminalProof;
    result: string;
    page: ProviderCommandOutput | null;
    nativePage: SynchronousCommandPage | null;
  } | null;
  settlement: Promise<void> | null;
  backgroundAdoption: Promise<void> | null;
  pendingProviderReceipt?: string;
  pendingOutput?: Array<{
    chunkId: string;
    chunk: string;
    stream: "stdout" | "stderr";
    streamFidelity: "separate" | "merged";
  }>;
};

/** Recognize a stale-epoch FENCE error from a backend op so the proxy retries
 *  against the re-resolved active sandbox (the existing fenced-retry role). A
 *  selfhosted `SelfhostedControlError` carries `.fenced`; a generic fence is
 *  matched on the message as a fallback. */
function isFenceError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  if ((error as { fenced?: unknown }).fenced === true) {
    return true;
  }
  const name =
    typeof (error as { name?: unknown }).name === "string" ? (error as { name: string }).name : "";
  const message =
    error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
  const haystack = `${name} ${message}`.toLowerCase();
  return haystack.includes("fenced") || (haystack.includes("epoch") && haystack.includes("super"));
}

function workspaceRootForBackend(session: RoutableBackendSession | undefined): string | null {
  const state = session?.state as { manifest?: { root?: unknown } } | undefined;
  return typeof state?.manifest?.root === "string" ? state.manifest.root : null;
}

function positiveProviderSessionId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function canonicalUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function providerSessionIdFromResult(result: unknown): number | null {
  if (typeof result === "string") {
    return positiveProviderSessionId(parseExecBannerSessionId(result));
  }
  if (!result || typeof result !== "object") return null;
  const record = result as { sessionId?: unknown; session_id?: unknown };
  return (
    positiveProviderSessionId(record.sessionId) ?? positiveProviderSessionId(record.session_id)
  );
}

function providerSessionIdFromArgs(args: unknown): number | null {
  if (!args || typeof args !== "object") return null;
  const record = args as { sessionId?: unknown; session_id?: unknown };
  return (
    positiveProviderSessionId(record.sessionId) ?? positiveProviderSessionId(record.session_id)
  );
}

function retainedProcessTerminalProof(
  result: string,
  providerSessionId: number,
  source?: object,
): RoutingRetainedProcessTerminalProof | null {
  const nativePage = (source as RoutableBackendSession | undefined)?.getSynchronousCommandOutput?.(
    result,
  );
  if (nativePage)
    // A trusted adapter can separately authenticate physical exit after losing
    // stream EOF. Settle physical custody after captured partial pages, while
    // the synchronous collector still rejects collectionUnavailable output.
    return nativePage.exitCode === null || nativePage.sessionId !== undefined
      ? null
      : { outcome: "exited", exitCode: nativePage.exitCode, reason: "provider_exit_banner" };
  if (isExecSessionLostBanner(result, providerSessionId, source)) {
    return {
      outcome: "lost",
      exitCode: null,
      reason: "provider_session_lost_banner",
    };
  }
  const exitCode = parseExecBannerExitCode(result);
  return exitCode === null ? null : { outcome: "exited", exitCode, reason: "provider_exit_banner" };
}

type DurableRetainedProcessTerminal = {
  state: "exited" | "lost";
  exitCode: number | null;
};

/** Recognize the structural DB fence without importing @opengeni/db into this
 * routing leaf. Property reads are guarded so a hostile thrown Proxy cannot
 * replace the original routing outcome. */
function durableRetainedProcessTerminal(error: unknown): DurableRetainedProcessTerminal | null {
  try {
    if (!error || typeof error !== "object") return null;
    const terminal = error as {
      name?: unknown;
      code?: unknown;
      state?: unknown;
      exitCode?: unknown;
    };
    if (
      terminal.name !== "SandboxRetainedProcessTerminalError" ||
      terminal.code !== "process_fenced" ||
      (terminal.state !== "exited" && terminal.state !== "lost") ||
      (terminal.exitCode !== null &&
        (typeof terminal.exitCode !== "number" || !Number.isSafeInteger(terminal.exitCode)))
    ) {
      return null;
    }
    if (terminal.state === "lost" && terminal.exitCode !== null) return null;
    return { state: terminal.state, exitCode: terminal.exitCode };
  } catch {
    return null;
  }
}

function terminalResult(
  terminal: DurableRetainedProcessTerminal,
  providerSessionId: number,
): string {
  return terminal.state === "exited" && terminal.exitCode !== null
    ? `Process exited with code ${terminal.exitCode}\n\nOutput:\n`
    : `write_stdin failed: session not found: ${providerSessionId}`;
}

function terminalMatchesProof(
  terminal: DurableRetainedProcessTerminal,
  proof: RoutingRetainedProcessTerminalProof,
): boolean {
  return terminal.state === proof.outcome && terminal.exitCode === proof.exitCode;
}

function formatExecResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") {
    throw new Error("sandbox process-control exec returned an invalid result");
  }
  const record = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    exitCode?: unknown;
    exit_code?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
  };
  const output = [record.output, record.stderr, record.stdout]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\n");
  const sessionId =
    positiveProviderSessionId(record.sessionId) ?? positiveProviderSessionId(record.session_id);
  if (sessionId !== null) {
    return `Process running with session ID ${sessionId}\n\nOutput:\n${output}`;
  }
  const exitCode =
    typeof record.exitCode === "number"
      ? record.exitCode
      : typeof record.exit_code === "number"
        ? record.exit_code
        : null;
  if (exitCode !== null && Number.isSafeInteger(exitCode)) {
    return `Process exited with code ${exitCode}\n\nOutput:\n${output}`;
  }
  throw new Error("sandbox process-control exec reported neither session id nor exit code");
}

/** Preserve the structural `exec()` contract when the active backend exposes
 * only the SDK's banner-returning `execCommand()` surface (Modal's current
 * shape). The routing proxy itself always exposes `exec()`, so returning the
 * raw banner string from that fallback makes downstream structural consumers
 * treat a string as `SandboxExecResult` and silently lose stdout, exit status,
 * and a yielded PTY's provider session id. */
function structuredExecResultFromBanner(result: string): {
  output: string;
  stdout: string;
  stderr: string;
  wallTimeSeconds: number;
  exitCode?: number | null;
  sessionId?: number;
} {
  const output = stripExecBanner(result);
  const sessionId = positiveProviderSessionId(parseExecBannerSessionId(result));
  if (sessionId !== null) {
    return { output, stdout: output, stderr: "", wallTimeSeconds: 0, sessionId };
  }
  return {
    output,
    stdout: output,
    stderr: "",
    wallTimeSeconds: 0,
    exitCode: parseExecBannerExitCode(result),
  };
}

function backendIdentity(
  backend: ResolvedActiveBackend | undefined,
): Readonly<Pick<ResolvedActiveBackend, "session" | "sandboxId" | "kind">> | undefined {
  return backend
    ? { session: backend.session, sandboxId: backend.sandboxId, kind: backend.kind }
    : undefined;
}

/** Which machine a call runs on now, and what happens when that changes. @internal */
class RoutingRoutes {
  protected readonly deps: RoutingSandboxSessionDeps;
  protected readonly maxFenceRetries: number;
  private boundWorkspaceRoot: string | null;
  private boundActiveRoute: ActivePointer | null = null;
  // The resolved-backend cache. Keyed by the FULL pointer tuple
  // `(activeEpoch, activeSandboxId)` — NOT the epoch alone. A swap bumps the epoch,
  // but a pointer can also change its target id WITHOUT an epoch bump: the
  // `sessions.active_sandbox_id` FK is `ON DELETE SET NULL`, so a cascade that
  // deletes the pointed-at sandbox row nulls the id at the SAME epoch. Keying on the
  // epoch alone would then keep serving the deleted/stale backend for that epoch
  // (issue #341 §5.2 — a swap-free route to the Shape-3 symptom). Keying on the tuple
  // makes any target change — epoch-bumped OR not — invalidate the cache so the next
  // op re-resolves (and, for a null id, re-resolves the session HOME).
  private cachedEpoch: number | undefined;
  private cachedSandboxId: string | null | undefined;
  protected cached: ResolvedActiveBackend | undefined;
  private readonly homeResolutions = new Map<number, Promise<ResolvedActiveBackend>>();
  // The last-resolved backend, exposed via the `state` getter (a method-free read
  // of the active backend's `state`). Updated on every resolve.
  protected lastResolved: ResolvedActiveBackend | undefined;
  // The first backend this proxy resolved (a lazy turn's first real box).
  private firstResolved: ResolvedActiveBackend | undefined;
  /** Claimed synchronously before the first dispatch awaits, so concurrent
   * callers cannot emit duplicate first-operation observations. */
  protected firstOperationClaimed = false;
  /** Provider session ids are scoped to one backend instance. Each entry copies
   * that exact resolved route so pointer movement can never redirect stdin,
   * polling, or process-group helpers to another box. */
  protected readonly retainedProcesses = new Map<number, RetainedProcessRecord>();
  /** Private cleanup follows the exact recipient, never the current route. */
  protected readonly secretScopes = new Map<RoutableBackendSession, Set<string>>();
  /** Attempt scopes already told that this sandbox could not receive a profile. */
  protected readonly profileDeliveryNoted = new Set<string>();
  protected readonly processControlReads = new Map<number, SharedProcessRead>();
  protected readonly commandOwnerBackends = new Set<RoutableBackendSession>();
  /** Every backend whose settled op-stream results may still need a final ack.
   * Keep old epoch targets too: a mid-turn swap must not orphan the machine the
   * previous command actually ran on. */
  private readonly opStreamBackends = new Set<RoutableBackendSession>();

  constructor(deps: RoutingSandboxSessionDeps) {
    this.deps = deps;
    this.maxFenceRetries = deps.maxFenceRetries ?? 3;
    this.boundWorkspaceRoot = deps.bindActiveRouteOnFirstResolve
      ? null
      : workspaceRootForBackend(deps.defaultResolved?.session);
    this.rememberOpStreamBackend(deps.defaultResolved?.session);
    if (deps.defaultResolved?.session) this.commandOwnerBackends.add(deps.defaultResolved.session);
  }

  private rememberOpStreamBackend(session: RoutableBackendSession | undefined): void {
    if (typeof session?.finalizeOpStreamOps === "function") {
      this.opStreamBackends.add(session);
    }
  }

  /**
   * Finalize every Connected Machine backend this stable proxy dispatched to.
   * Callers own the durability point: worker turns invoke this after history is
   * persisted; one-off API calls invoke it after their result has been accepted
   * in memory. A failed backend stays registered so a later durability hook can
   * retry it. Scoped hooks retain backends for other results; the complete
   * boundary forgets successful backends.
   */
  async finalizeOpStreamOps(toolCallIds?: readonly string[]): Promise<void> {
    const failures: unknown[] = [];
    for (const backend of [...this.opStreamBackends]) {
      try {
        await backend.finalizeOpStreamOps?.(toolCallIds);
        if (toolCallIds === undefined) this.opStreamBackends.delete(backend);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "one or more routed op-stream finalizers failed");
    }
  }

  /**
   * A method-free read of the active backend's `state` (best-effort: the last
   * resolved backend, falling back to the default backend resolved at construction
   * so this is non-empty BEFORE the first op). Consumers that read `session.state`
   * (instanceId/decoration) get the active backend's state.
   *
   * CRITICAL: this returns the underlying backend's `state` OBJECT BY REFERENCE
   * (never a fresh `{}` when a backend exists). The @openai/agents SDK both READS
   * `session.state.manifest` and WRITES `session.state.manifest = nextManifest`
   * (providedSessionManifest); returning the live object by reference means those
   * property writes land on the real backend state and persist. Only when NO
   * backend has been resolved yet (no default seeded, no op dispatched) do we
   * return an empty object — and that path no longer occurs in the turn wiring,
   * which always seeds `defaultResolved`.
   */
  get state(): unknown {
    const backendState = (this.lastResolved ?? this.deps.defaultResolved)?.session.state;
    return backendState ?? {};
  }

  /** @internal The backend whose `state` the getter above returns right now:
   *  the object the SDK's provided-session manifest check reads when a run
   *  starts. The worker compares it across runs to tell whether the session
   *  moved between them; `kind` tells a real backend from a placeholder default. */
  stateBackend():
    | Readonly<Pick<ResolvedActiveBackend, "session" | "sandboxId" | "kind">>
    | undefined {
    return backendIdentity(this.lastResolved ?? this.deps.defaultResolved);
  }

  /** @internal The first backend this proxy resolved, if any. A lazy turn's
   *  proxy starts on a placeholder default, so this is its first real box. */
  firstResolvedBackend():
    | Readonly<Pick<ResolvedActiveBackend, "session" | "sandboxId" | "kind">>
    | undefined {
    return backendIdentity(this.firstResolved);
  }

  /**
   * Re-read the pointer and resolve the active backend, using the per-epoch cache.
   * The cache is keyed by `activeEpoch`: if the epoch is unchanged we return the
   * cached backend; if it moved (a swap) we re-resolve and update the cache. This
   * is THE per-call re-read that makes a mid-turn swap land on the next op.
   */
  protected async resolve(
    remainingFenceRetries = this.maxFenceRetries,
  ): Promise<ResolvedActiveBackend> {
    const resolved = await resolveRoutedCallRoute(() => this.resolveRoute(remainingFenceRetries));
    noteRoutedCallRouteResolved();
    return resolved;
  }

  /**
   * Between tool batches, before the next model request: resolve a route that
   * moved since this attempt last used it, so a move this attempt cannot serve
   * (another workspace root, or a home it cannot reach) raises its typed
   * transition at that clean boundary rather than on the first call of the
   * next batch, after the model already chose it. A move this attempt can
   * serve is adopted exactly as its next operation would adopt it.
   */
  async assertActiveRouteContinuable(): Promise<void> {
    await this.resolveRoute();
  }

  private async resolveRoute(
    remainingFenceRetries = this.maxFenceRetries,
  ): Promise<ResolvedActiveBackend> {
    const pointer = await this.deps.readPointer();
    if (
      this.boundActiveRoute &&
      (this.boundActiveRoute.activeEpoch !== pointer.activeEpoch ||
        this.boundActiveRoute.activeSandboxId !== pointer.activeSandboxId)
    ) {
      throw new RoutingActiveRouteChangedError(this.boundActiveRoute, pointer);
    }
    if (
      this.cachedEpoch === pointer.activeEpoch &&
      this.cachedSandboxId === pointer.activeSandboxId &&
      this.cached
    ) {
      return this.cached;
    }
    // Home repair may prepare the release client before publishing a handle.
    // Concurrent first operations must join that preparation, including its
    // failure, instead of each resuming/preparing the replacement independently.
    // Explicit machine routes retain their existing resolution behavior.
    if (pointer.activeSandboxId !== null)
      return await this.resolvePointer(pointer, remainingFenceRetries);
    const pending = this.homeResolutions.get(pointer.activeEpoch);
    if (pending) return await pending;
    const resolution = this.resolvePointer(pointer, remainingFenceRetries);
    this.homeResolutions.set(pointer.activeEpoch, resolution);
    try {
      return await resolution;
    } finally {
      this.homeResolutions.delete(pointer.activeEpoch);
    }
  }

  private async resolvePointer(
    pointer: ActivePointer,
    remainingFenceRetries: number,
  ): Promise<ResolvedActiveBackend> {
    const fromEpoch = this.cachedEpoch ?? pointer.activeEpoch;
    let resolved: ResolvedActiveBackend;
    try {
      resolved = await this.deps.resolveActiveBackend(pointer);
    } catch (error) {
      // A human move can retire personal-machine authority between the pointer
      // read and connection resolution. Nothing has dispatched yet. Retry only
      // when the durable route really moved, within the existing fence budget;
      // unchanged-route revocation/errors must still fail closed.
      if (remainingFenceRetries > 0) {
        const current = await this.deps.readPointer();
        if (
          current.activeEpoch !== pointer.activeEpoch ||
          current.activeSandboxId !== pointer.activeSandboxId
        ) {
          return await this.resolve(remainingFenceRetries - 1);
        }
      }
      throw error;
    }
    // Re-entrancy guard: a resolver that returns THIS proxy as the active backend
    // makes every op (exec/readFile/…) dispatch back into resolve() -> the same
    // backend -> forever (a silent async infinite recursion that HANGS the turn,
    // not a stack overflow). Fail loud instead — a wiring bug must surface as a
    // legible error, never a hung turn.
    if ((resolved.session as unknown) === this) {
      throw new Error(
        "RoutingSandboxSession.resolveActiveBackend returned the proxy itself as the active backend (re-entrancy) — the resolver must return the underlying box session, not the routing proxy.",
      );
    }
    const routed: ResolvedActiveBackend = {
      ...resolved,
      activeEpoch: pointer.activeEpoch,
    };
    if (this.deps.bindActiveRouteOnFirstResolve) {
      if (
        this.boundActiveRoute &&
        (this.boundActiveRoute.activeEpoch !== pointer.activeEpoch ||
          this.boundActiveRoute.activeSandboxId !== pointer.activeSandboxId)
      ) {
        throw new RoutingActiveRouteChangedError(this.boundActiveRoute, pointer);
      }
      this.boundActiveRoute ??= { ...pointer };
    }
    const resolvedWorkspaceRoot = workspaceRootForBackend(routed.session);
    if (this.deps.bindActiveRouteOnFirstResolve && this.boundWorkspaceRoot === null) {
      this.boundWorkspaceRoot = resolvedWorkspaceRoot;
    }
    if (
      this.boundWorkspaceRoot !== null &&
      resolvedWorkspaceRoot !== null &&
      !connectedMachineWorkspaceRootsEqual(resolvedWorkspaceRoot, this.boundWorkspaceRoot)
    ) {
      throw new RoutingWorkspaceRootChangedError(this.boundWorkspaceRoot, resolvedWorkspaceRoot);
    }
    this.rememberOpStreamBackend(routed.session);
    this.cachedEpoch = pointer.activeEpoch;
    this.cachedSandboxId = pointer.activeSandboxId;
    this.cached = routed;
    this.firstResolved ??= routed;
    this.lastResolved = routed;
    this.commandOwnerBackends.add(routed.session);
    this.deps.onTransition?.({
      type:
        this.cachedEpoch !== undefined && fromEpoch !== pointer.activeEpoch
          ? "epoch-changed"
          : "resolved",
      fromEpoch,
      toEpoch: pointer.activeEpoch,
      sandboxId: routed.sandboxId,
      kind: routed.kind,
    });
    return routed;
  }

  protected invalidate(backend: ResolvedActiveBackend): void {
    this.cachedEpoch = undefined;
    this.cachedSandboxId = undefined;
    this.cached = undefined;
    this.deps.onTransition?.({
      type: "fenced-retry",
      fromEpoch: backend.activeEpoch ?? 0,
      toEpoch: 0,
      sandboxId: backend.sandboxId,
      kind: backend.kind,
    });
  }
}

/** Calls the resolved machine once: admission, timing and what a fault means. @internal */
class RoutingProviderCalls extends RoutingRoutes {
  /**
   * Run one complete routed operation, timed when the routed-operation
   * observer is set or it belongs to a timed tool call. Untimed, it runs
   * exactly as before. The timing never affects the operation.
   */
  protected async observeRoutedOperation<T>(
    op: string,
    backend: string | undefined,
    operation: (timing: RoutingSandboxFirstOperationTiming | undefined) => Promise<T>,
  ): Promise<T> {
    let callTiming: RoutedSandboxOperationTiming | undefined;
    try {
      callTiming = openRoutedSandboxOperation();
    } catch {
      callTiming = undefined;
    }
    if (!this.deps.onRoutedOperation && !callTiming) return await operation(undefined);
    const timing: RoutingSandboxFirstOperationTiming = {
      phases: {},
      ...(backend ? { backend } : {}),
    };
    const startedAt = performance.now();
    let outcome: RoutingSandboxPhaseOutcome = "failed";
    try {
      const result = callTiming
        ? await callTiming.run(async () => await operation(timing))
        : await operation(timing);
      outcome = "completed";
      return result;
    } catch (error) {
      if (isReadOnlyPathProbeMiss(op, error) || isCallerPathRejection(op, error)) {
        outcome = "completed";
      }
      throw error;
    } finally {
      this.reportRoutedOperation(op, outcome, performance.now() - startedAt, timing, callTiming);
    }
  }

  /** Diagnostics for one complete routed operation; never affects it. */
  private reportRoutedOperation(
    op: string,
    outcome: RoutingSandboxPhaseOutcome,
    elapsedMs: number,
    timing: RoutingSandboxFirstOperationTiming,
    callTiming: RoutedSandboxOperationTiming | undefined,
  ): void {
    const durationMs = Math.max(0, elapsedMs);
    if (callTiming) {
      const phasesMs: Partial<Record<Exclude<ToolCallSandboxPhase, "other">, number>> = {};
      try {
        for (const [phase, observed] of Object.entries(timing.phases) as Array<
          [RoutingSandboxFirstOperationPhase, RoutingSandboxFirstOperationPhaseObservation]
        >) {
          const name = TOOL_CALL_SANDBOX_PHASE[phase];
          if (name) phasesMs[name] = (phasesMs[name] ?? 0) + observed.durationMs;
        }
      } catch {
        // Diagnostics never participate in routing or settlement authority.
      }
      // Always closed, so the call's busy time never stays open.
      try {
        callTiming.close({ durationMs, phasesMs });
      } catch {
        // Diagnostics never participate in routing or settlement authority.
      }
    }
    try {
      this.deps.onRoutedOperation?.({
        op,
        outcome,
        durationMs,
        phases: timing.phases,
        ...(timing.backend ? { backend: timing.backend } : {}),
      });
    } catch {
      // Diagnostics never participate in routing or settlement authority.
    }
  }

  /**
   * Admit a mutating dispatch's provider call before its durable admission,
   * so a backoff or a refusal never holds an open admission row and a refused
   * call writes none. Without a budget (or for a non-mutating dispatch) the
   * call is admitted where it is made, as before.
   */
  protected async withEarlyProviderCallAdmission<T>(
    op: string | null,
    run: (earlyAdmission: EarlyProviderCallAdmission | undefined) => Promise<T>,
  ): Promise<T> {
    const admitted = op === null ? null : await this.admitProviderCall(op);
    if (!admitted) return await run(undefined);
    let settle: RoutingSandboxProviderCallSettle | undefined = admitted;
    try {
      return await run({
        take: () => {
          const taken = settle;
          settle = undefined;
          return taken;
        },
      });
    } finally {
      // A no-op once the provider call settled it.
      admitted("not_dispatched");
    }
  }

  /** Admit one provider call through the request's budget, if it has one. A
   * call made while an enclosing durable admission is open does not back off. */
  private async admitProviderCall(op: string): Promise<RoutingSandboxProviderCallSettle | null> {
    const admit = this.deps.admitProviderCall;
    if (!admit) return null;
    return openMutationAdmission.getStore() ? await admit(op, { backoff: false }) : await admit(op);
  }

  /** Admit one physical provider call that does not go through
   * {@link invokeProviderOperation} (process cancellation and capture helpers),
   * so a direct request's budget counts and bounds it too. */
  protected async withProviderCallAdmission<T>(op: string, fn: () => Promise<T>): Promise<T> {
    const settle = await this.admitProviderCall(op);
    let outcome: RoutingSandboxOperationObservation["outcome"] | "not_dispatched" =
      "not_dispatched";
    try {
      // The request may have stopped after this call was admitted: then it
      // never reaches the provider, and its failure count starts here.
      settle?.start?.();
      outcome = "failed";
      const result = await fn();
      outcome = "ok";
      return result;
    } finally {
      try {
        settle?.(outcome);
      } catch {
        // Admission bookkeeping never changes the provider result.
      }
    }
  }

  protected observeCaptureWait(
    op: string,
    backend: ResolvedActiveBackend,
    captureWaitStage: "admission" | "provider",
    observation: RoutingSandboxWaitObservation,
  ): void {
    try {
      this.deps.onCaptureWait?.({
        backend: backend.kind,
        op,
        outcome: observation.outcome === "completed" ? "ok" : "failed",
        durationMs: observation.durationMs,
        captureWaitStage,
      });
    } catch {
      // Capture admission and provider execution never depend on telemetry.
    }
  }

  protected async invokeProviderOperation<T>(
    op: string,
    backend: ResolvedActiveBackend,
    fn: () => Promise<T>,
    onCaptureWait?: (observation: RoutingSandboxWaitObservation) => void,
    admitted?: RoutingSandboxProviderCallSettle,
  ): Promise<T> {
    // Admission runs before the call is timed or observed: a refused call
    // never reached the provider and is no provider failure. A mutating
    // dispatch was admitted before its durable admission already.
    const settleAdmission = admitted ?? (await this.admitProviderCall(op));
    const startedAt = performance.now();
    let outcome: RoutingSandboxOperationObservation["outcome"] = "failed";
    let materializationFailureReason: MaterializationFailureReason | undefined;
    // Until the gate opens the call has not been dispatched: a call stopped
    // while it waits (or refused at `start`) never reached the provider.
    let dispatched = false;
    let refused = false;
    // The call starts once the provider gate is open (it may have waited
    // behind a capture): it is counted against the failures from then, and
    // refused there if its request stopped in the meantime.
    const dispatch = async (): Promise<T> => {
      try {
        settleAdmission?.start?.();
      } catch (error) {
        refused = true;
        throw error;
      }
      dispatched = true;
      return await fn();
    };
    try {
      const result = await withSandboxProviderOperation(
        backend.session,
        dispatch,
        onCaptureWait,
        settleAdmission?.signal,
      );
      outcome = "ok";
      return result;
    } catch (error) {
      if (!dispatched) refused = true;
      if (refused) throw error;
      retainTypedMutationUncertainty(error);
      materializationFailureReason = materializationVerificationDiagnostic(error)?.reason;
      if (isReadOnlyPathProbeMiss(op, error)) {
        outcome = "not_found";
      } else if (isCallerPathRejection(op, error)) {
        outcome = "rejected";
      }
      throw error;
    } finally {
      try {
        settleAdmission?.(refused ? "not_dispatched" : outcome);
      } catch {
        // Admission bookkeeping never changes the provider result.
      }
      // A refused call never reached the provider: it is no provider outcome.
      if (!refused) {
        try {
          this.deps.onOperation?.({
            backend: backend.kind,
            op,
            outcome,
            durationMs: Math.max(0, performance.now() - startedAt),
            ...(materializationFailureReason ? { materializationFailureReason } : {}),
          });
        } catch {
          // Telemetry is never part of provider or durable-settlement authority.
        }
      }
    }
  }

  /**
   * The failure-visibility boundary for the `exec_command` SDK capability tool — the
   * dominant fault surface, and the one whose thrown `SelfhostedControlError` reaches
   * the model wrapped by the SDK's generic tool-error function as
   * "…Please try again. Error: …" — actively wrong for a machine that is offline, a
   * consent that is not granted, or an oversized reply. Since the SDK closure-captures
   * its `errorFunction` (there is no seam to attach one to its internally-built tools),
   * we render the fault into the doctrine's four fields HERE and return it as the
   * tool's string result — legible, in-band, and free of the misleading wrapper.
   * (`apply_patch` already surfaces `error.message` via the SDK's own catch; the
   * skills / `view_image` tools consume their session methods internally, so they are
   * rendered elsewhere or left to their own SDK renderers — not this string boundary.)
   *
   * A FENCE error is re-thrown, NEVER rendered: `dispatch` already retries it against
   * a re-resolved backend, and a fence that escapes retries is a routing condition the
   * turn handles, not a model-facing fault. Any non-selfhosted error (a Modal fault, a
   * `RoutingUnsupportedError`) is re-thrown unchanged.
   */
  protected renderSelfhostedFaultOrThrow(error: unknown, backendKind?: string): string {
    if (error instanceof SelfhostedControlError && !error.fenced) {
      return renderSelfhostedFault(error, selfhostedFaultContext(backendKind));
    }
    throw error;
  }
}

/** Commands that keep running after the call that started them, and the record of who owns them. @internal */
class RoutingRetainedProcesses extends RoutingProviderCalls {
  protected registerRetainedProcess(
    process: RoutingRetainedProcess,
    backend: ResolvedActiveBackend,
  ): RetainedProcessRecord {
    if (this.retainedProcesses.has(process.providerSessionId)) {
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        `Provider session ${process.providerSessionId} was yielded while that locator was already retained; neither process was rebound`,
      );
    }
    this.bindRetainedProviderCommand(process, backend);
    const record: RetainedProcessRecord = {
      process,
      backend,
      durable: !this.deps.afterMutation,
      pendingParentPromotion: null,
      pendingMutationSettlement: null,
      pendingTerminal: null,
      settlement: null,
      backgroundAdoption: null,
    };
    this.retainedProcesses.set(process.providerSessionId, record);
    return record;
  }

  private bindRetainedProviderCommand(
    process: RoutingRetainedProcess,
    backend: ResolvedActiveBackend,
  ): void {
    if (!process.providerCommand) return;
    const persistence = this.deps.providerCommandPersistence?.(process);
    if (!persistence || !backend.session.bindProviderCommand)
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        "Provider command has no protected retention adapter; its mutation was not replayed",
      );
    backend.session.bindProviderCommand(
      process.providerSessionId,
      process.providerCommand,
      persistence,
    );
  }

  protected retainedProcess(providerSessionId: number): RetainedProcessRecord {
    const retained = this.retainedProcesses.get(providerSessionId);
    if (!retained) throw new RoutingRetainedProcessNotFoundError(providerSessionId);
    return retained;
  }

  /** Reconstruct one process that was already promoted durably by an earlier
   * request. Adoption never reads the active pointer and never repeats parent
   * promotion. It can bind only to the exact construction-time default backend;
   * callers must reject non-default routes until they can independently rebuild
   * that provider session from its copied durable identity. */
  adoptRetainedProcess(input: RoutingRetainedProcessAdoption): void {
    this.bindDurableRetainedProcess(input, this.deps.defaultResolved);
  }

  protected bindDurableRetainedProcess(
    input: RoutingRetainedProcessAdoption,
    seed: ResolvedActiveBackend | undefined,
  ): void {
    const providerSessionId = positiveProviderSessionId(input.process.providerSessionId);
    if (
      providerSessionId === null ||
      !canonicalUuid(input.process.id) ||
      !seed ||
      seed.sandboxId !== input.backend.sandboxId ||
      seed.leaseEpoch !== input.backend.leaseEpoch ||
      seed.providerInstanceId !== input.backend.providerInstanceId ||
      !Number.isSafeInteger(input.backend.activeEpoch) ||
      input.backend.activeEpoch < 0
    ) {
      throw new RoutingMutationOutcomeUnknownError(
        "adoptRetainedProcess",
        `Retained provider session ${input.process.providerSessionId} did not match the exact default backend identity`,
      );
    }
    const existing = this.retainedProcesses.get(providerSessionId);
    if (existing) {
      if (
        existing.process.id === input.process.id &&
        existing.backend.session === seed.session &&
        existing.backend.sandboxId === input.backend.sandboxId &&
        existing.backend.leaseEpoch === input.backend.leaseEpoch &&
        existing.backend.providerInstanceId === input.backend.providerInstanceId &&
        existing.backend.activeEpoch === input.backend.activeEpoch
      ) {
        return;
      }
      throw new RoutingMutationOutcomeUnknownError(
        "adoptRetainedProcess",
        `Provider session ${providerSessionId} is already bound to a different retained process identity`,
      );
    }
    this.bindRetainedProviderCommand(input.process, seed);
    this.retainedProcesses.set(providerSessionId, {
      process: { ...input.process },
      backend: {
        ...seed,
        activeEpoch: input.backend.activeEpoch,
      },
      durable: true,
      pendingParentPromotion: null,
      pendingMutationSettlement: null,
      pendingTerminal: null,
      settlement: null,
      backgroundAdoption: null,
    });
  }

  protected async ensureParentPromotion(record: RetainedProcessRecord): Promise<void> {
    if (record.durable) return;
    const pending = record.pendingParentPromotion;
    if (!pending || !this.deps.afterMutation) {
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        `Retained provider session ${record.process.providerSessionId} has no confirmed durable parent admission`,
      );
    }
    try {
      const result = await this.deps.afterMutation(pending);
      if (result) this.confirmDurableRejectedPromotion(record, result);
      record.pendingParentPromotion = null;
      record.durable = true;
    } catch (error) {
      throw new RoutingMutationOutcomeUnknownError(
        pending.op,
        `Yielded sandbox process ${record.process.providerSessionId} could not confirm its durable promotion; tracking remains pinned to the original backend`,
        { cause: error },
      );
    }
    if (pending.result !== undefined) await this.captureRetainedOutput(record, pending.result);
  }

  protected confirmDurableRejectedPromotion(
    record: RetainedProcessRecord,
    result: RoutingMutationSettlementResult,
  ): void {
    if (
      result.status !== "retained_process_durable_output_rejected" ||
      result.retainedProcess.id !== record.process.id ||
      result.retainedProcess.providerSessionId !== record.process.providerSessionId
    ) {
      throw new RoutingMutationOutcomeUnknownError(
        "retainProcess",
        `Durable promotion result did not match retained provider session ${record.process.providerSessionId}`,
      );
    }
    record.pendingParentPromotion = null;
    record.durable = true;
  }

  protected async settleRetainedProcess(
    record: RetainedProcessRecord,
    proof: RoutingRetainedProcessTerminalProof,
    result: string,
  ): Promise<void> {
    const pending = this.rememberTerminalPage(record, proof, result);
    if (
      pending.proof.outcome !== proof.outcome ||
      pending.proof.exitCode !== proof.exitCode ||
      pending.proof.reason !== proof.reason
    ) {
      throw new RoutingMutationOutcomeUnknownError(
        "settleProcess",
        `Retained provider session ${record.process.providerSessionId} produced conflicting terminal proof`,
      );
    }
    record.settlement ??= (async () => {
      await this.ensureParentPromotion(record);
      await this.deps.settleProcess?.({
        backend: record.backend,
        process: record.process,
        proof: pending.proof,
      });
      await releaseNativeSynchronousCommandOutput(record.backend.session, pending.result);
      this.retainedProcesses.delete(record.process.providerSessionId);
      record.pendingTerminal = null;
    })();
    try {
      await record.settlement;
    } catch (error) {
      const durableTerminal = durableRetainedProcessTerminal(error);
      if (durableTerminal && terminalMatchesProof(durableTerminal, pending.proof)) {
        // Another authority settled the same physical terminal outcome first.
        // The reason may differ (for example provider-instance loss versus the
        // local provider-session-lost banner), but state + exit code are the
        // immutable physical truth. Forget the local route without replaying.
        record.settlement = null;
        await releaseNativeSynchronousCommandOutput(record.backend.session, pending.result);
        record.pendingTerminal = null;
        this.retainedProcesses.delete(record.process.providerSessionId);
        return;
      }
      // A failed DB settlement is not permission to forget the physical process.
      // Keep the exact route and immutable proof so the next control poll retries
      // settlement without issuing a command against a new backend.
      record.settlement = null;
      throw new RoutingMutationOutcomeUnknownError(
        "settleProcess",
        `Retained provider session ${record.process.providerSessionId} reached a terminal state but durable settlement failed; tracking remains pinned`,
        { cause: error },
      );
    }
  }

  private rememberTerminalPage(
    record: RetainedProcessRecord,
    proof: RoutingRetainedProcessTerminalProof,
    result: string,
  ): NonNullable<RetainedProcessRecord["pendingTerminal"]> {
    if (record.pendingTerminal) return record.pendingTerminal;
    const page = record.backend.session.getProviderCommandOutput?.(result);
    const nativePage = record.backend.session.getSynchronousCommandOutput?.(result);
    record.pendingTerminal = {
      proof,
      result,
      page: page ? structuredClone(page) : null,
      nativePage: nativePage ? structuredClone(nativePage) : null,
    };
    return record.pendingTerminal;
  }

  protected async flushPendingProcessMutation(
    record: RetainedProcessRecord,
    snapshot?: ProcessReadSnapshot,
  ): Promise<string | null> {
    const pending = record.pendingMutationSettlement;
    if (!pending) return null;
    try {
      await this.deps.afterProcessMutation?.(pending);
      record.pendingMutationSettlement = null;
    } catch (error) {
      const durableTerminal =
        pending.outcome === "resolved" ? durableRetainedProcessTerminal(error) : null;
      if (durableTerminal) {
        // The retried settlement committed, but the process was durably
        // settled terminal first and the pending output was rejected. Report
        // the stored terminal truth; nothing is replayed.
        record.pendingMutationSettlement = null;
        record.pendingTerminal = null;
        this.retainedProcesses.delete(record.process.providerSessionId);
        return terminalResult(durableTerminal, record.process.providerSessionId);
      }
      throw new RoutingMutationOutcomeUnknownError(
        pending.op,
        `Retained-process mutation ${pending.op} still lacks durable physical settlement; no later process mutation was admitted`,
        { cause: error },
      );
    }
    if (pending.outcome === "resolved" && typeof pending.result === "string") {
      const proof = retainedProcessTerminalProof(
        pending.result,
        record.process.providerSessionId,
        record.backend.session,
      );
      snapshot?.(
        pending.result,
        record.backend.session.getProviderCommandOutput?.(pending.result) ?? null,
        record.backend.session.getSynchronousCommandOutput?.(pending.result) ?? null,
      );
      if (proof) this.rememberTerminalPage(record, proof, pending.result);
      await this.captureRetainedOutput(record, pending.result);
      if (proof) {
        await this.settleRetainedProcess(record, proof, pending.result);
        return pending.result;
      }
    }
    return null;
  }

  protected async dispatchProcessMutation(args: unknown): Promise<string> {
    return await this.observeRoutedOperation(
      "writeStdin",
      this.retainedProcessBackendKind(args),
      async (timing) => {
        const dispatchOnce = async (): Promise<string> =>
          await this.withEarlyProviderCallAdmission(
            "writeStdin",
            async (earlyAdmission) =>
              await this.runRetainedProcessOperation(args, true, (snapshot) =>
                this.dispatchProcessMutationOnce(args, snapshot, earlyAdmission, timing),
              ),
          );
        const track = this.deps.trackWorkspaceMutation;
        return track ? await track(dispatchOnce) : await dispatchOnce();
      },
    );
  }

  /** The backend a retained-process operation is pinned to, for diagnostics. */
  private retainedProcessBackendKind(args: unknown): string | undefined {
    try {
      const providerSessionId = providerSessionIdFromArgs(args);
      return providerSessionId === null
        ? undefined
        : this.retainedProcesses.get(providerSessionId)?.backend.kind;
    } catch {
      return undefined;
    }
  }

  private async dispatchProcessMutationOnce(
    args: unknown,
    snapshot: ProcessReadSnapshot,
    earlyAdmission?: EarlyProviderCallAdmission,
    timing?: RoutingSandboxFirstOperationTiming,
  ): Promise<string> {
    assertNoCaughtMutationOutputRejection();
    const providerSessionId = providerSessionIdFromArgs(args);
    if (providerSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const record = this.retainedProcess(providerSessionId);
    await this.captureRetainedOutput(record);
    const priorTerminal = await this.flushPendingProcessMutation(record, snapshot);
    if (priorTerminal !== null) {
      await this.deps.observeProcessTerminal?.(record);
      return priorTerminal;
    }
    if (record.pendingTerminal) {
      const terminal = record.pendingTerminal;
      snapshot(terminal.result, terminal.page, terminal.nativePage);
      await this.settleRetainedProcess(record, terminal.proof, terminal.result);
      await this.deps.observeProcessTerminal?.(record);
      return terminal.result;
    }
    await this.ensureParentPromotion(record);
    const op = "writeStdin";
    let admission: unknown;
    try {
      admission = this.deps.beforeProcessMutation
        ? await timedOperationPhase(
            timing,
            "mutationAdmission",
            async () =>
              await this.deps.beforeProcessMutation?.({
                op,
                backend: record.backend,
                process: record.process,
              }),
          )
        : undefined;
    } catch (error) {
      const durableTerminal = durableRetainedProcessTerminal(error);
      if (!durableTerminal) throw error;
      // Durable settlement won the race before this model-visible mutation was
      // admitted. Never call the provider; return the stored result through the
      // ordinary output path so the turn controller drops its shell registration.
      this.retainedProcesses.delete(providerSessionId);
      await this.deps.observeProcessTerminal?.(record);
      return terminalResult(durableTerminal, providerSessionId);
    }
    const write = record.backend.session.writeStdin;
    if (!write) throw new RoutingUnsupportedError(op, record.backend.kind);
    let result: string;
    try {
      const providerArgs = await withSecretStdin(args);
      result = await timedOperationPhase(
        timing,
        "providerOperation",
        async () =>
          await this.invokeProviderOperation(
            op,
            record.backend,
            () => write.call(record.backend.session, providerArgs),
            undefined,
            earlyAdmission?.take(),
          ),
      );
    } catch (error) {
      let inputUnknown = false;
      try {
        inputUnknown = error instanceof ProviderCommandInputOutcomeUnknownError;
      } catch {
        // An unreadable provider graph cannot manufacture typed input proof.
      }
      if (this.deps.afterProcessMutation) {
        const pending: PendingProcessMutationSettlement = {
          op,
          backend: record.backend,
          process: record.process,
          admission,
          outcome: "rejected",
        };
        try {
          const settle = this.deps.afterProcessMutation;
          await timedOperationPhase(
            timing,
            "mutationSettlement",
            async () => await settle.call(this.deps, pending),
          );
        } catch (settlementError) {
          record.pendingMutationSettlement = pending;
          throw new RoutingMutationOutcomeUnknownError(
            op,
            inputUnknown
              ? "Retained-process stdin acknowledgement and durable settlement unavailable; input may have been accepted. Do not resend stdin."
              : "Retained-process stdin rejected at the provider but lost durable settlement; it was not replayed",
            inputUnknown
              ? {
                  cause: new AggregateError([error, settlementError]),
                  retainedProcess: record.process,
                }
              : { cause: settlementError },
          );
        }
      }
      if (inputUnknown) {
        // Preserve native input proof across the retained route, including its
        // genuine byte-range cause and exact locator. Both SDK-facing rendering
        // and direct tool faults must forbid input replay.
        throw new RoutingMutationOutcomeUnknownError(
          op,
          "Provider stdin acknowledgement unavailable; input may have been accepted and was not resent. Do not resend stdin.",
          { cause: error, retainedProcess: record.process },
        );
      }
      throw error;
    }
    snapshot(
      result,
      record.backend.session.getProviderCommandOutput?.(result) ?? null,
      record.backend.session.getSynchronousCommandOutput?.(result) ?? null,
    );
    if (this.deps.afterProcessMutation) {
      const pending: PendingProcessMutationSettlement = {
        op,
        backend: record.backend,
        process: record.process,
        admission,
        outcome: "resolved",
        result,
      };
      try {
        const settle = this.deps.afterProcessMutation;
        await timedOperationPhase(
          timing,
          "mutationSettlement",
          async () => await settle.call(this.deps, pending),
        );
      } catch (error) {
        if (isRoutingMutationOutputRejectedError(error)) throw error;
        const durableTerminal = durableRetainedProcessTerminal(error);
        if (durableTerminal) {
          // The provider call returned and its admission is physically
          // settled, but durable settlement (the reaper's exact-proof
          // reconciliation) won the race and recorded the process terminal
          // first, so this output was rejected. Mirror the admission race:
          // forget the local route, report the stored terminal truth instead
          // of the rejected provider bytes, and never replay the provider call.
          this.retainedProcesses.delete(providerSessionId);
          await this.deps.observeProcessTerminal?.(record);
          return terminalResult(durableTerminal, providerSessionId);
        }
        record.pendingMutationSettlement = pending;
        throw new RoutingMutationOutcomeUnknownError(
          op,
          `Retained-process stdin returned from the provider but lost durable settlement; tracking remains pinned and it was not replayed`,
          { cause: error },
        );
      }
    }
    const proof = retainedProcessTerminalProof(result, providerSessionId, record?.backend.session);
    if (proof) this.rememberTerminalPage(record, proof, result);
    await this.captureRetainedOutput(record, result);
    if (proof) {
      await this.settleRetainedProcess(record, proof, result);
      await this.deps.observeProcessTerminal?.(record);
    }
    return result;
  }

  protected async dispatchProcessControl(
    args: unknown,
    modelVisible = false,
    onPage?: ProcessReadSnapshot,
  ): Promise<string> {
    return await this.observeRoutedOperation(
      "writeStdin",
      this.retainedProcessBackendKind(args),
      async (timing) =>
        await this.runRetainedProcessOperation(
          args,
          modelVisible,
          (snapshot) => this.dispatchProcessControlOnce(args, modelVisible, snapshot, timing),
          onPage,
        ),
    );
  }

  private async runRetainedProcessOperation(
    args: unknown,
    modelVisible: boolean,
    operation: (snapshot: ProcessReadSnapshot) => Promise<string>,
    onPage?: ProcessReadSnapshot,
  ): Promise<string> {
    const providerSessionId = providerSessionIdFromArgs(args);
    if (providerSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const existing = this.processControlReads.get(providerSessionId);
    const record = this.retainedProcesses.get(providerSessionId);
    const shared: SharedProcessRead = { result: Promise.resolve("") };
    const snapshot: ProcessReadSnapshot = (result, page, nativePage) => {
      shared.snapshot = {
        result,
        page: page ? structuredClone(page) : null,
        nativePage: nativePage ? structuredClone(nativePage) : null,
      };
      onPage?.(result, shared.snapshot.page, shared.snapshot.nativePage);
    };
    const pending = (async () => {
      if (existing) {
        const result = await existing.result.catch(() => null);
        if (
          result !== null &&
          retainedProcessTerminalProof(result, providerSessionId, record?.backend.session)
        ) {
          if (existing.snapshot?.result === result)
            snapshot(result, existing.snapshot.page, existing.snapshot.nativePage);
          if (modelVisible && record) await this.deps.observeProcessTerminal?.(record);
          return result;
        }
      }
      return await operation(snapshot);
    })();
    shared.result = pending;
    this.processControlReads.set(providerSessionId, shared);
    try {
      return await pending;
    } finally {
      if (this.processControlReads.get(providerSessionId) === shared)
        this.processControlReads.delete(providerSessionId);
    }
  }

  private async dispatchProcessControlOnce(
    args: unknown,
    modelVisible: boolean,
    onPage: ProcessReadSnapshot,
    timing?: RoutingSandboxFirstOperationTiming,
  ): Promise<string> {
    const providerSessionId = providerSessionIdFromArgs(args);
    if (providerSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const record = this.retainedProcess(providerSessionId);
    if (
      !modelVisible &&
      args &&
      typeof args === "object" &&
      (args as { chars?: unknown }).chars === "\u0003" &&
      record.process.providerCommand?.kind === "modal-router-v1" &&
      record.process.providerCommand.supervision
    ) {
      await this.ensureParentPromotion(record);
      if (
        !(await this.withProviderCallAdmission(
          "cancelSupervisedCommand",
          async () =>
            await record.backend.session.cancelSupervisedCommand?.(
              providerSessionId,
              "explicit_stop",
            ),
        ))
      )
        throw new Error("Supervised command cancellation is unavailable");
      args = { ...args, chars: "" };
    }
    await this.captureRetainedOutput(record);
    const priorTerminal = await this.flushPendingProcessMutation(record, onPage);
    if (priorTerminal !== null) {
      if (modelVisible) await this.deps.observeProcessTerminal?.(record);
      return priorTerminal;
    }
    if (record.pendingTerminal) {
      const terminal = record.pendingTerminal;
      onPage(terminal.result, terminal.page, terminal.nativePage);
      await this.settleRetainedProcess(record, terminal.proof, terminal.result);
      if (modelVisible) await this.deps.observeProcessTerminal?.(record);
      return terminal.result;
    }
    await this.ensureParentPromotion(record);
    const write = record.backend.session.writeStdin;
    if (!write) throw new RoutingUnsupportedError("writeStdin", record.backend.kind);
    const result = await timedOperationPhase(
      timing,
      "providerOperation",
      async () =>
        await this.invokeProviderOperation("writeStdin", record.backend, () =>
          write.call(record.backend.session, args),
        ),
    );
    onPage(
      result,
      record.backend.session.getProviderCommandOutput?.(result) ?? null,
      record.backend.session.getSynchronousCommandOutput?.(result) ?? null,
    );
    const proof = retainedProcessTerminalProof(result, providerSessionId, record?.backend.session);
    if (proof) this.rememberTerminalPage(record, proof, result);
    await this.captureRetainedOutput(record, result);
    if (proof) {
      await this.settleRetainedProcess(record, proof, result);
      if (modelVisible) await this.deps.observeProcessTerminal?.(record);
    }
    return result;
  }

  protected async captureRetainedOutput(
    record: RetainedProcessRecord,
    result?: unknown,
  ): Promise<void> {
    if (!this.deps.captureProcessOutput) return;
    // Router byte-offset pages atomically append output and advance the exact
    // expected cursor. Never send these through the append-then-ack path.
    const atomicReceipt =
      record.pendingProviderReceipt ?? (typeof result === "string" ? result : undefined);
    if (
      atomicReceipt &&
      record.backend.session.captureCommandOutput &&
      record.backend.session.getProviderCommandOutput?.(atomicReceipt)
    ) {
      record.pendingProviderReceipt = atomicReceipt;
      try {
        const capture = record.backend.session.captureCommandOutput;
        if (
          await this.withProviderCallAdmission(
            "captureCommandOutput",
            async () => await capture.call(record.backend.session, atomicReceipt),
          )
        ) {
          delete record.pendingProviderReceipt;
          return;
        }
      } catch (error) {
        throw new RoutingMutationOutcomeUnknownError(
          "captureProcessOutput",
          "Provider output atomic capture remains pending; the provider operation was not replayed",
          { cause: error, retainedProcess: record.process },
        );
      }
      delete record.pendingProviderReceipt;
    }
    const providerPage = record.backend.session.getProviderCommandOutput?.(result);
    const nativePage = record.backend.session.getSynchronousCommandOutput?.(result);
    const structured =
      nativePage ??
      (result && typeof result === "object"
        ? (result as { stdout?: unknown; stderr?: unknown })
        : null);
    if (providerPage) {
      if (typeof result === "string") record.pendingProviderReceipt = result;
      for (const page of providerPage.chunks) {
        if (page.text)
          (record.pendingOutput ??= []).push({
            chunkId: page.chunkId,
            chunk: page.text,
            stream: page.stream,
            streamFidelity: providerPage.streamFidelity ?? "separate",
          });
      }
    } else if (
      structured &&
      (typeof structured.stdout === "string" || typeof structured.stderr === "string")
    ) {
      if (nativePage && typeof result === "string") record.pendingProviderReceipt = result;
      for (const stream of ["stdout", "stderr"] as const) {
        const chunk = structured[stream];
        if (typeof chunk === "string" && chunk)
          (record.pendingOutput ??= []).push({
            chunkId: nativePage?.outputCursor
              ? `${nativePage.outputCursor.identity}:${stream}:${nativePage.outputCursor.expected[stream]}:${nativePage.outputCursor.next[stream]}`
              : crypto.randomUUID(),
            chunk,
            stream,
            streamFidelity: "separate",
          });
      }
    } else if (result !== undefined) {
      const banner = formatExecResult(result);
      const chunk = isExecSessionLostBanner(
        banner,
        record.process.providerSessionId,
        record.backend.session,
      )
        ? ""
        : stripExecBanner(banner);
      if (chunk)
        (record.pendingOutput ??= []).push({
          chunkId: crypto.randomUUID(),
          chunk,
          stream: "stdout",
          streamFidelity: "merged",
        });
    }
    while (record.pendingOutput?.length) {
      const pending = record.pendingOutput[0]!;
      try {
        await this.deps.captureProcessOutput({
          backend: record.backend,
          process: record.process,
          ...pending,
        });
      } catch (error) {
        throw new RoutingMutationOutcomeUnknownError(
          "captureProcessOutput",
          "Provider output could not be retained; the exact chunk remains pending and the operation was not replayed",
          { cause: error, retainedProcess: record.process },
        );
      }
      record.pendingOutput.shift();
    }
    const receipt =
      record.pendingProviderReceipt ?? (typeof result === "string" ? result : undefined);
    if (receipt !== undefined) {
      await record.backend.session.acknowledgeCommandOutput?.(receipt);
      delete record.pendingProviderReceipt;
    }
  }
}

/** Runs one operation on the resolved machine, again after a move or a lost machine when that is safe. @internal */
class RoutingDispatch extends RoutingRetainedProcesses {
  /**
   * Dispatch an op to the currently-active backend, retrying on a stale-epoch
   * fence. The sequence per attempt:
   *   1. re-read the pointer + resolve the active backend (cached by epoch),
   *   2. run `fn(activeSession)`,
   *   3. on a FENCE error (the pointer moved under us / the backend rejected a
   *      stale epoch), INVALIDATE the cache and retry against the re-resolved
   *      active sandbox — up to `maxFenceRetries`.
   * A non-fence error propagates immediately (it is a real op failure, not a swap
   * race).
   */
  protected async dispatch<T>(
    op: string,
    mutatesWorkspace: boolean,
    fn: (session: RoutableBackendSession, backend: ResolvedActiveBackend) => Promise<T>,
    supervisionEligible = false,
    onMutationAdmissionRefused?: (error: unknown) => void,
    pinnedBackend?: ResolvedActiveBackend,
    retainedProcessIntent?: RetainedProcessIntent,
  ): Promise<T> {
    return await this.observeRoutedOperation(op, pinnedBackend?.kind, async (timing) => {
      const dispatchOnce = async (): Promise<T> =>
        await this.withEarlyProviderCallAdmission(
          mutatesWorkspace ? op : null,
          async (earlyAdmission) =>
            await this.dispatchObserved(
              op,
              mutatesWorkspace,
              fn,
              supervisionEligible,
              onMutationAdmissionRefused,
              pinnedBackend,
              retainedProcessIntent,
              earlyAdmission,
              timing,
            ),
        );
      const track = mutatesWorkspace ? this.deps.trackWorkspaceMutation : undefined;
      return track ? await track(dispatchOnce) : await dispatchOnce();
    });
  }

  private async dispatchObserved<T>(
    op: string,
    mutatesWorkspace: boolean,
    fn: (session: RoutableBackendSession, backend: ResolvedActiveBackend) => Promise<T>,
    supervisionEligible = false,
    onMutationAdmissionRefused?: (error: unknown) => void,
    pinnedBackend?: ResolvedActiveBackend,
    retainedProcessIntent?: RetainedProcessIntent,
    earlyAdmission?: EarlyProviderCallAdmission,
    routedTiming?: RoutingSandboxFirstOperationTiming,
  ): Promise<T> {
    const firstOperationObserver = this.deps.onFirstOperation;
    if (this.firstOperationClaimed || !firstOperationObserver) {
      return await this.dispatchWithRetries(
        op,
        mutatesWorkspace,
        fn,
        routedTiming,
        supervisionEligible,
        onMutationAdmissionRefused,
        pinnedBackend,
        retainedProcessIntent,
        earlyAdmission,
      );
    }
    this.firstOperationClaimed = true;
    const startedAt = performance.now();
    // The first operation's phases are also the routed observation's.
    const timing: RoutingSandboxFirstOperationTiming = routedTiming ?? { phases: {} };
    let outcome: RoutingSandboxPhaseOutcome = "failed";
    try {
      const result = await this.dispatchWithRetries(
        op,
        mutatesWorkspace,
        fn,
        timing,
        supervisionEligible,
        onMutationAdmissionRefused,
        pinnedBackend,
        retainedProcessIntent,
        earlyAdmission,
      );
      outcome = "completed";
      return result;
    } catch (error) {
      if (isReadOnlyPathProbeMiss(op, error) || isCallerPathRejection(op, error)) {
        outcome = "completed";
      }
      throw error;
    } finally {
      try {
        firstOperationObserver({
          op,
          outcome,
          durationMs: Math.max(0, performance.now() - startedAt),
          phases: timing.phases,
        });
      } catch {
        // Diagnostics never participate in routing or settlement authority.
      }
    }
  }

  /** Classify loss on the copied backend, including read-only preflight. This
   * path never admits work or retries the failed operation on a new route. */
  private async throwProviderError(
    op: string,
    backend: ResolvedActiveBackend,
    error: unknown,
  ): Promise<never> {
    if (!isFenceError(error) && backend.sandboxId === null && this.deps.onDefaultBackendError) {
      const loss = await this.deps.onDefaultBackendError({
        op,
        error,
        kind: backend.kind,
        backend,
      });
      if (loss) {
        this.invalidate(backend);
        throw new RoutingBackendRecoveryRequiredError(op, loss.leaseEpoch, loss.recovery);
      }
    }
    throw error;
  }

  private async dispatchWithRetries<T>(
    op: string,
    mutatesWorkspace: boolean,
    fn: (session: RoutableBackendSession, backend: ResolvedActiveBackend) => Promise<T>,
    firstOperationTiming?: RoutingSandboxFirstOperationTiming,
    supervisionEligible = false,
    onMutationAdmissionRefused?: (error: unknown) => void,
    pinnedBackend?: ResolvedActiveBackend,
    retainedProcessIntent?: RetainedProcessIntent,
    earlyAdmission?: EarlyProviderCallAdmission,
  ): Promise<T> {
    let attempt = 0;
    let lastError: unknown;
    while (attempt <= this.maxFenceRetries) {
      assertNoCaughtMutationOutputRejection();
      const resolutionStartedAt = performance.now();
      let resolutionOutcome: RoutingSandboxPhaseOutcome = "failed";
      let backend: ResolvedActiveBackend;
      try {
        backend = pinnedBackend ?? (await this.resolve());
        noteRoutedCallRouteResolved();
        resolutionOutcome = "completed";
        if (firstOperationTiming) firstOperationTiming.backend = backend.kind;
      } finally {
        recordFirstOperationPhase(
          firstOperationTiming,
          "resolution",
          performance.now() - resolutionStartedAt,
          resolutionOutcome,
        );
      }
      // Admission failures are NOT provider fence errors and must never enter
      // the retry/rebind loop. If this exact route cannot advance its durable
      // mutation generation, fail before the provider sees the operation.
      const supervisionReady =
        supervisionEligible &&
        backend.kind === "modal" &&
        ((await this.deps.providerSupervisionReady?.()) ?? false);
      let verifiedSupervision: { sandboxId: string; taskId: string } | undefined;
      if (supervisionReady) {
        if (
          !backend.session.verifyCommandSupervisionCapability ||
          !this.deps.afterMutation ||
          !this.deps.providerCommandPersistence
        )
          throw new Error(
            "Supervised command requires exact-instance verification and durable reservation wiring",
          );
        try {
          const verify = backend.session.verifyCommandSupervisionCapability;
          verifiedSupervision = await this.withProviderCallAdmission(
            "verifyCommandSupervisionCapability",
            async () => await verify.call(backend.session),
          );
        } catch (error) {
          // A missing helper is merely an incompatible instance. Only the
          // existing sandbox-scoped classifier may retire a missing provider.
          return await this.throwProviderError(op, backend, error);
        }
        if (
          backend.providerInstanceId &&
          verifiedSupervision.sandboxId !== backend.providerInstanceId
        )
          throw new Error("Supervision capability does not match the admitted provider instance");
      }
      let admission: unknown;
      let reservedProcess: RoutingRetainedProcess | undefined;
      if (mutatesWorkspace && this.deps.beforeMutation) {
        const admissionStartedAt = performance.now();
        let admissionWaitMs = 0;
        let admissionOutcome: RoutingSandboxPhaseOutcome = "failed";
        try {
          admission = await this.deps.beforeMutation({
            op,
            backend,
            onCaptureWait: (observation: RoutingSandboxWaitObservation) => {
              admissionWaitMs += Math.max(0, observation.durationMs);
              recordFirstOperationPhase(
                firstOperationTiming,
                "snapshotWait",
                observation.durationMs,
                observation.outcome,
              );
              this.observeCaptureWait(op, backend, "admission", observation);
            },
          });
          admissionOutcome = "completed";
        } catch (error) {
          // Only this boundary knows that the command never reached provider
          // dispatch. Keep proof local to this call and preserve the original
          // error's identity/type for every existing admission-fence consumer.
          try {
            onMutationAdmissionRefused?.(error);
          } catch {
            // A caller's proof observer cannot change admission or its error.
          }
          throw error;
        } finally {
          recordFirstOperationPhase(
            firstOperationTiming,
            "mutationAdmission",
            Math.max(0, performance.now() - admissionStartedAt - admissionWaitMs),
            admissionOutcome,
          );
        }
      }
      let result: T;
      try {
        const providerStartedAt = performance.now();
        let providerWaitMs = 0;
        let providerOutcome: RoutingSandboxPhaseOutcome = "failed";
        try {
          result = await this.invokeProviderOperation(
            op,
            backend,
            () =>
              withProviderCommandHandle(this.deps.providerCommandHandle?.(admission), () =>
                withCommandSupervisionReady(supervisionReady, () =>
                  withSupervisedLaunchReservation(
                    {
                      reserve: async (command) => {
                        const handle = this.deps.providerCommandHandle?.(admission);
                        if (!supervisionReady || !handle || reservedProcess || !command.supervision)
                          throw new Error("Invalid supervised launch reservation");
                        if (
                          command.sandboxId !== verifiedSupervision?.sandboxId ||
                          command.taskId !== verifiedSupervision.taskId
                        )
                          throw new Error(
                            "Modal task changed after supervision capability verification",
                          );
                        const process = {
                          id: crypto.randomUUID(),
                          providerSessionId: handle,
                          providerCommand: command,
                        };
                        reservedProcess = process;
                        const reservationResult = await this.deps.afterMutation!({
                          op,
                          backend,
                          admission,
                          outcome: "resolved",
                          retainedProcess: process,
                          ...retainedProcessIntentFields(retainedProcessIntent),
                        });
                        // Even a durable-but-authority-rejected reservation must
                        // never dispatch user work. Its exact row remains recoverable.
                        if (reservationResult)
                          throw new RoutingMutationOutcomeUnknownError(
                            op,
                            "Supervised launch reservation lost authority before dispatch",
                            { retainedProcess: process },
                          );
                        const persisted =
                          await this.deps.providerCommandPersistence!(process).load();
                        if (!persisted || !isDeepStrictEqual(persisted, command))
                          throw new Error(
                            "Supervised launch reservation did not retain the exact invocation",
                          );
                        const record = this.registerRetainedProcess(process, backend);
                        if (retainedProcessIntent)
                          record.retainedProcessIntent = retainedProcessIntent;
                        record.durable = true;
                      },
                    },
                    () =>
                      mutatesWorkspace && this.deps.beforeMutation
                        ? openMutationAdmission.run(true, () => fn(backend.session, backend))
                        : fn(backend.session, backend),
                  ),
                ),
              ),
            (observation) => {
              providerWaitMs += Math.max(0, observation.durationMs);
              recordFirstOperationPhase(
                firstOperationTiming,
                "snapshotWait",
                observation.durationMs,
                observation.outcome,
              );
              this.observeCaptureWait(op, backend, "provider", observation);
            },
            earlyAdmission?.take(),
          );
          providerOutcome = "completed";
        } catch (error) {
          if (isReadOnlyPathProbeMiss(op, error) || isCallerPathRejection(op, error)) {
            providerOutcome = "completed";
          }
          throw error;
        } finally {
          recordFirstOperationPhase(
            firstOperationTiming,
            "providerOperation",
            Math.max(0, performance.now() - providerStartedAt - providerWaitMs),
            providerOutcome,
          );
        }
      } catch (error) {
        // Composite imports retain each physical shell under a fresh child
        // admission. Their enclosing callback has stopped, but that child is
        // still the writer. Close only the enclosing fence, never its process.
        const child =
          op !== "exec" && op !== "execCommand"
            ? error instanceof RoutingMutationOutcomeUnknownError
              ? error.retainedProcess
              : error instanceof SynchronousCommandOutcomeUnknownError && error.sessionId !== null
                ? this.retainedProcesses.get(error.sessionId)?.process
                : undefined
            : undefined;
        if (mutatesWorkspace && child) {
          const childRecord = this.retainedProcesses.get(child.providerSessionId);
          const childIntent = childRecord?.retainedProcessIntent;
          try {
            await this.deps.afterMutation?.({
              op,
              backend,
              admission,
              outcome: "resolved",
              ...retainedProcessIntentFields(childIntent),
            });
          } catch (cause) {
            throw new RoutingMutationOutcomeUnknownError(
              op,
              "Composite execution remains unknown; its original child command and enclosing settlement remain retained",
              { cause, retainedProcess: child },
            );
          }
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Composite execution completion is pending or unknown; its original child command remains retained and was not replayed",
            { cause: error, retainedProcess: child },
          );
        }
        if (
          !reservedProcess &&
          error instanceof ProviderCommandStartOutcomeUnknownError &&
          mutatesWorkspace &&
          this.deps.afterMutation
        ) {
          const handle = this.deps.providerCommandHandle?.(admission);
          if (!handle) throw error;
          const process: RoutingRetainedProcess = {
            id: crypto.randomUUID(),
            providerSessionId: handle,
            providerCommand: error.command,
          };
          const record = this.registerRetainedProcess(process, backend);
          if (retainedProcessIntent) record.retainedProcessIntent = retainedProcessIntent;
          const settlement: PendingParentPromotion = {
            op,
            backend,
            admission,
            outcome: "outcome_unknown",
            retainedProcess: process,
            ...retainedProcessIntentFields(retainedProcessIntent),
          };
          record.pendingParentPromotion = settlement;
          try {
            const rejected = await this.deps.afterMutation(settlement);
            if (rejected) this.confirmDurableRejectedPromotion(record, rejected);
            else record.durable = true;
            record.pendingParentPromotion = null;
          } catch (cause) {
            throw new RoutingMutationOutcomeUnknownError(
              op,
              "Command Start outcome is unknown and exact invocation promotion remains unresolved; it was not replayed",
              { cause: new AggregateError([error, cause]), retainedProcess: process },
            );
          }
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Command Start outcome is unknown; its exact invocation is retained and was not replayed",
            { cause: error, retainedProcess: process },
          );
        }
        if (reservedProcess) {
          if (
            (error instanceof ProviderCommandStartRejectedError ||
              error instanceof ModalCommandStartNotDispatchedError ||
              error instanceof ModalCommandStartPreDispatchUnavailableError) &&
            reservedProcess.providerCommand?.kind === "modal-router-v1"
          ) {
            const persistence = this.deps.providerCommandPersistence?.(reservedProcess);
            if (persistence?.rejectSupervisedLaunch) {
              try {
                await persistence.rejectSupervisedLaunch(reservedProcess.providerCommand);
              } catch (cause) {
                throw new RoutingMutationOutcomeUnknownError(
                  op,
                  "Never-started provider call could not settle its exact reservation",
                  { cause, retainedProcess: reservedProcess },
                );
              }
              this.retainedProcesses.delete(reservedProcess.providerSessionId);
              throw error;
            }
          }
          // A retained pre-dispatch identity is never erased or converted into
          // ordinary rejected-admission settlement. Reconciliation owns it.
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Reserved supervised launch did not return; exact invocation retained and not replayed",
            { cause: error, retainedProcess: reservedProcess },
          );
        }
        const partialMutation = error instanceof ChannelAPartialMutationError;
        if (mutatesWorkspace && this.deps.afterMutation) {
          const settlementStartedAt = performance.now();
          let settlementOutcome: RoutingSandboxPhaseOutcome = "failed";
          try {
            await this.deps.afterMutation({
              op,
              backend,
              admission,
              outcome: partialMutation ? "resolved" : "rejected",
              ...retainedProcessIntentFields(retainedProcessIntent),
            });
            settlementOutcome = "completed";
          } catch (settlementError) {
            this.invalidate(backend);
            throw new RoutingMutationOutcomeUnknownError(
              op,
              partialMutation
                ? `Mutating sandbox operation "${op}" partially applied at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed`
                : `Mutating sandbox operation "${op}" rejected at the provider but lost its durable physical settlement; its outcome is unknown and it was not replayed`,
              { cause: settlementError },
            );
          } finally {
            recordFirstOperationPhase(
              firstOperationTiming,
              "mutationSettlement",
              performance.now() - settlementStartedAt,
              settlementOutcome,
            );
          }
        }
        if (partialMutation) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" partially applied before a later batch item failed; the complete operation was not replayed`,
            { cause: error },
          );
        }
        if (!isFenceError(error)) {
          return await this.throwProviderError(op, backend, error);
        }
        this.invalidate(backend);
        if (mutatesWorkspace) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" was fenced after provider admission; its outcome is unknown and it was not replayed`,
            { cause: error },
          );
        }
        // Stale-epoch fence: the active pointer moved mid-op. Drop the cache so
        // the next resolve re-reads the NEW pointer and the op lands on the new
        // active sandbox (the fenced-retry role). Bounded by maxFenceRetries.
        if (pinnedBackend) throw error;
        lastError = error;
        attempt += 1;
        continue;
      }

      const yieldedSessionId =
        mutatesWorkspace && (op === "exec" || op === "execCommand")
          ? providerSessionIdFromResult(result)
          : null;
      const providerCommand =
        yieldedSessionId === null ? null : backend.session.getProviderCommand?.(yieldedSessionId);
      const retainedProcess =
        reservedProcess ??
        (yieldedSessionId === null
          ? undefined
          : {
              id: crypto.randomUUID(),
              providerSessionId: yieldedSessionId,
              ...(providerCommand ? { providerCommand } : {}),
            });
      const retainedRecord = retainedProcess
        ? reservedProcess
          ? this.retainedProcess(reservedProcess.providerSessionId)
          : this.registerRetainedProcess(retainedProcess, backend)
        : null;
      if (retainedRecord && retainedProcessIntent)
        retainedRecord.retainedProcessIntent = retainedProcessIntent;

      if (mutatesWorkspace && this.deps.afterMutation && !reservedProcess) {
        const settlement: PendingParentPromotion = {
          op,
          backend,
          admission,
          outcome: "resolved",
          result,
          ...(retainedProcess ? { retainedProcess } : {}),
          ...retainedProcessIntentFields(retainedProcessIntent),
        };
        const settlementStartedAt = performance.now();
        let settlementOutcome: RoutingSandboxPhaseOutcome = "failed";
        try {
          const settlementResult = await this.deps.afterMutation(settlement);
          settlementOutcome = "completed";
          if (retainedRecord && settlementResult) {
            this.confirmDurableRejectedPromotion(retainedRecord, settlementResult);
            this.invalidate(backend);
            throw new RoutingMutationOutcomeUnknownError(
              op,
              `Mutating sandbox operation "${op}" yielded provider session ${retainedRecord.process.providerSessionId}; durable promotion succeeded but stale authority rejected its output, and the operation was not replayed`,
              { retainedProcess: retainedRecord.process },
            );
          }
          if (retainedRecord) retainedRecord.durable = true;
        } catch (error) {
          if (isRoutingMutationOutputRejectedError(error) && !retainedRecord) {
            this.invalidate(backend);
            throw error;
          }
          if (
            error instanceof RoutingMutationOutcomeUnknownError &&
            error.retainedProcess !== null
          ) {
            throw error;
          }
          if (retainedRecord) retainedRecord.pendingParentPromotion = settlement;
          this.invalidate(backend);
          throw new RoutingMutationOutcomeUnknownError(
            op,
            retainedRecord
              ? `Mutating sandbox operation "${op}" yielded provider session ${retainedRecord.process.providerSessionId} but lost durable process promotion; exact-backend tracking remains and the operation was not replayed`
              : `Mutating sandbox operation "${op}" returned from the provider but lost its durable route settlement; its outcome is unknown and it was not replayed`,
            {
              cause: error,
              // Promotion is not yet durable, so the rejected provider output
              // must not reach the caller. The locator is nevertheless bound
              // to this proxy's exact backend and pending parent promotion.
              // Hand it to turn finalization so process-control can retry that
              // same promotion and drain the already-running process without
              // replaying the workspace mutation.
              ...(retainedRecord ? { retainedProcess: retainedRecord.process } : {}),
            },
          );
        } finally {
          recordFirstOperationPhase(
            firstOperationTiming,
            "mutationSettlement",
            performance.now() - settlementStartedAt,
            settlementOutcome,
          );
        }
      }

      // Durable process promotion validated this exact route under the same
      // transaction that retained the parent admission. Later pointer movement
      // cannot invalidate or redirect that process, so return its locator and
      // let process-aware methods use the copied backend identity.
      if (retainedRecord) {
        await this.captureRetainedOutput(retainedRecord, result);
        try {
          await backend.session.releaseSupervisedCommand?.(
            retainedRecord.process.providerSessionId,
          );
        } catch (cause) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            "Supervisor release is unresolved after durable retention; the exact command remains tracked and was not replayed",
            { cause, retainedProcess: retainedRecord.process },
          );
        }
        return result;
      }

      // Reject output produced by a route that changed while the provider call
      // was in flight. Reads can safely retry on the new route. Mutations cannot:
      // their provider effect may already have happened on the old route.
      let current: ActivePointer;
      try {
        current = await this.deps.readPointer();
      } catch (error) {
        if (mutatesWorkspace) {
          this.invalidate(backend);
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" returned from the provider but its route could not be revalidated; its outcome is unknown and it was not replayed`,
            { cause: error },
          );
        }
        throw error;
      }
      if (
        current.activeEpoch !== backend.activeEpoch ||
        current.activeSandboxId !== backend.sandboxId
      ) {
        this.invalidate(backend);
        if (mutatesWorkspace) {
          throw new RoutingMutationOutcomeUnknownError(
            op,
            `Mutating sandbox operation "${op}" completed on a superseded route; its output was rejected and it was not replayed`,
          );
        }
        lastError = new Error(`sandbox route changed while "${op}" was in flight`);
        attempt += 1;
        continue;
      }
      return result;
    }
    // Exhausted retries against a relentless swap-storm: surface the fence so the
    // caller (turn) backs off — never loop forever.
    throw lastError ?? new Error(`routing op "${op}" exhausted fence retries`);
  }
}

/** Starts commands, talks to them and stops them. @internal */
class RoutingCommands extends RoutingDispatch {
  // ── The forwarded structural surface ──────────────────────────────────────
  // Every method is PRESENT on the proxy (the SDK binds presence once) and
  // dispatches to the active backend at call-time. A missing backend method
  // degrades via the natural fallback or RoutingUnsupportedError.

  get [ROUTING_COMMAND_DISPATCH_OPTIONS](): true {
    return true;
  }

  async exec(args: unknown, options?: RoutingCommandDispatchOptions): Promise<unknown> {
    return this.dispatch(
      "exec",
      true,
      async (s, backend) => {
        notifyRemoteOperationTransportSelected(s);
        const providerArgs = withManagedBackendCommandPrefix(
          args,
          backend,
          options?.managedBackendCommandPrefix,
        );
        if (s.exec) {
          return s.exec(providerArgs);
        }
        // Some backends (selfhosted) only expose exec; others only execCommand.
        if (s.execCommand) {
          return structuredExecResultFromBanner(await s.execCommand(providerArgs));
        }
        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
      },
      eligibleForSupervision(args),
    );
  }

  /**
   * Start one internal job that outlives its request, such as a workspace
   * file transfer. It runs through the provider command channel like any
   * background command: once it yields, it is retained under its own process
   * holder, which keeps the box warm without heartbeats until the existing
   * reconciler settles its exit or loss, and idle command containment bounds
   * it once nobody uses the session. It is not a model-visible session
   * background command, and it is never natively supervised, so containment
   * applies to it. Returns the structured result of the launch's yield.
   */
  async execRetainedJob(
    args: ChannelAExecArgs,
    options?: WorkspaceTransferJobOptions,
  ): Promise<ChannelAExecResult> {
    return await this.execRetainedJobOnBackend(args, undefined, options);
  }

  protected async execRetainedJobOnBackend(
    args: ChannelAExecArgs,
    pinnedBackend?: ResolvedActiveBackend,
    options?: WorkspaceTransferJobOptions,
  ): Promise<ChannelAExecResult> {
    const raw = await this.dispatch(
      "exec",
      true,
      async (s, backend) => {
        notifyRemoteOperationTransportSelected(s);
        // A Connected Machine or compute home runs the agent protocol, whose
        // plain exec waits for the end: it yields into its own internal
        // custody instead (and refuses without it), never into a visible
        // command and never as a blocking exec.
        const agentSession = s as RoutableBackendSession & {
          execRetainedJob?: (args: ChannelAExecArgs) => Promise<ChannelAExecResult>;
        };
        if (typeof agentSession.execRetainedJob === "function")
          return await agentSession.execRetainedJob(args);
        // A managed provider's native exec yields with its provider session:
        // the same command channel as internal filesystem commands, on Modal
        // its durable command locator. The raw receipt goes back unchanged,
        // for atomic output capture.
        if (backend.kind === "modal" && s.execCommand) return await s.execCommand(args);
        if (s.exec) return await s.exec(args);
        if (s.execCommand) return await s.execCommand(args);
        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
      },
      // Never natively supervised: idle command containment bounds it.
      false,
      undefined,
      pinnedBackend,
      {
        purpose: "workspace_transfer",
        ...(options?.transferPartialPath
          ? { transferPartialPath: options.transferPartialPath }
          : {}),
      },
    );
    return typeof raw === "string"
      ? structuredExecResultFromBanner(raw)
      : (raw as ChannelAExecResult);
  }

  /** Internal filesystem execution. Keep the raw receipt through promotion
   * and atomic output capture, then observe only its copied process route. */
  async execSynchronous(
    args: ChannelAExecArgs,
    runner: SynchronousCommandRunner = executeSynchronousCommand,
  ): Promise<SynchronousCommandResult> {
    return await this.execSynchronousOnBackend(args, runner);
  }

  protected async execSynchronousOnBackend(
    args: ChannelAExecArgs,
    runner: SynchronousCommandRunner,
    pinnedBackend?: ResolvedActiveBackend,
  ): Promise<SynchronousCommandResult> {
    // Cancellation transport selection, pending-start control, and the launch
    // must refer to one physical backend, even before a handle is returned.
    const backend = pinnedBackend ?? (await this.resolve());
    noteRoutedCallRouteResolved();
    const pages = new Map<
      unknown,
      ReturnType<NonNullable<ProviderCommandSession["getProviderCommandOutput"]>>
    >();
    const nativePages = new Map<unknown, SynchronousCommandPage>();
    const snapshot = (session: RoutableBackendSession, result: unknown) => {
      const page = session.getProviderCommandOutput?.(result);
      if (page) pages.set(result, page);
      const nativePage = session.getSynchronousCommandOutput?.(result);
      if (nativePage) nativePages.set(result, nativePage);
    };
    const session: ChannelASession = {
      exec: async (input) => {
        const raw = await this.dispatch(
          "exec",
          true,
          async (provider) => {
            notifyRemoteOperationTransportSelected(provider);
            const result =
              backend.kind === "modal"
                ? provider.execCommand
                  ? await provider.execCommand(input)
                  : provider.exec
                    ? await provider.exec(input)
                    : (() => {
                        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
                      })()
                : provider.exec
                  ? await provider.exec(input)
                  : provider.execCommand
                    ? await provider.execCommand(input)
                    : (() => {
                        throw new RoutingUnsupportedError("exec", this.cached?.kind ?? "unknown");
                      })();
            snapshot(provider, result);
            return result;
          },
          eligibleForSupervision(input),
          undefined,
          backend,
          { purpose: "synchronous_filesystem" },
        );
        const result =
          typeof raw === "string"
            ? structuredExecResultFromBanner(raw)
            : (raw as ChannelAExecResult);
        const page = pages.get(raw);
        if (page) pages.set(result, page);
        const nativePage = nativePages.get(raw);
        if (nativePage) nativePages.set(result, nativePage);
        if (!page && !nativePage && typeof raw === "string") {
          // A banner can supply a locator/status, never complete separate
          // streams. Do not make its projection look like native raw output.
          delete result.stdout;
          delete result.stderr;
        }
        return result;
      },
      writeStdin: async (input) =>
        await this.dispatchProcessControl(input, false, (result, page, nativePage) => {
          if (page) pages.set(result, page);
          if (nativePage) nativePages.set(result, nativePage);
        }),
      getProviderCommandOutput: (result) => pages.get(result) ?? null,
      getSynchronousCommandOutput: (result) => nativePages.get(result) ?? null,
      supportsPty: () => Boolean(backend.session.supportsPty?.()),
      commandCancellationTransport: async () => {
        if (backend.session.commandCancellationTransport)
          return await backend.session.commandCancellationTransport();
        return backend.session.cancelExecCommand && backend.session.supportsPty?.() === false
          ? "remote_operation"
          : "shell_session";
      },
      cancelExecCommand: async (opId) => (await backend.session.cancelExecCommand?.(opId)) ?? false,
      ...(backend.session.observeExecCommand
        ? {
            observeExecCommand: async (opId: string) =>
              await this.withProviderCallAdmission(
                "observeExecCommand",
                async () => await backend.session.observeExecCommand!(opId),
              ),
          }
        : {}),
      cancelPendingExecCommand: async () => {
        if (!backend.session.cancelPendingExecCommand) return;
        await this.withProviderCallAdmission(
          "cancelPendingExecCommand",
          async () => await backend.session.cancelPendingExecCommand?.(),
        );
      },
      cancelSupervisedCommand: (handle, reason) => this.cancelSupervisedCommand(handle, reason),
      hasRetainedProcess: (handle) => this.hasRetainedProcess(handle),
      reconcileRetainedProcess: (handle) => this.reconcileRetainedProcess(handle),
      retainedProcessHasTypedHandleLoss: (handle) => this.retainedProcessHasTypedHandleLoss(handle),
      writeStdinForProcessControl: (input) =>
        this.dispatchProcessControl(input, false, (result, page, nativePage) => {
          if (page) pages.set(result, page);
          if (nativePage) nativePages.set(result, nativePage);
        }),
      execCommandForProcessControl: (handle, input) =>
        this.execCommandForProcessControl(handle, input),
    };
    try {
      return await withNativeSynchronousCommandCollection(backend.session as ChannelASession, () =>
        runner(session, args),
      );
    } catch (error) {
      if (
        error instanceof SynchronousCommandOutcomeUnknownError &&
        isRoutingMutationOutputRejectedError(error.cause)
      )
        throw error.cause;
      throw error;
    } finally {
      pages.clear();
      nativePages.clear();
    }
  }

  async execCommand(args: unknown, options?: RoutingCommandDispatchOptions): Promise<string> {
    // The backend each provider error came from, keyed by the error itself so
    // a fault is never attributed to an earlier attempt's backend: a Connected
    // Machine's offline copy differs from a compute box's.
    const faultBackendKinds = new WeakMap<object, string>();
    try {
      return await this.dispatch(
        "execCommand",
        true,
        async (s, backend) => {
          try {
            const providerArgs = withManagedBackendCommandPrefix(
              args,
              backend,
              options?.managedBackendCommandPrefix,
            );
            if (providerArgs === args) return await this.execOnBackend(s, backend, args);
            // A credential profile bound to exactly this command follows it
            // past the prefix, as it does past a session decorator's.
            return await runWithSecretCarryForRewrittenCommand(
              (args as { cmd?: unknown }).cmd,
              (providerArgs as { cmd: string }).cmd,
              () => this.execOnBackend(s, backend, providerArgs),
            );
          } catch (error) {
            if (typeof error === "object" && error !== null) {
              faultBackendKinds.set(error, backend.kind);
            }
            throw error;
          }
        },
        eligibleForSupervision(args),
        options?.onMutationAdmissionRefused,
      );
    } catch (error) {
      // Render a terminal selfhosted fault as the tool's result (four fields, correct
      // verdict) instead of letting the SDK mislabel it "Please try again".
      return this.renderSelfhostedFaultOrThrow(
        error,
        typeof error === "object" && error !== null ? faultBackendKinds.get(error) : undefined,
      );
    }
  }

  private async execOnBackend(
    s: RoutableBackendSession,
    backend: ResolvedActiveBackend,
    args: unknown,
  ): Promise<string> {
    notifyRemoteOperationTransportSelected(s);
    // Secret delivery happens here, below every recorder: connected
    // machines deliver natively in their own session; every other
    // backend gets a sourced-then-deleted env file.
    if (backend.kind === "selfhosted") this.noteNativeSecretScope(s, args);
    const providerArgs =
      backend.kind === "selfhosted" ? args : await this.withSecretEnvFile(s, backend, args);
    if (s.execCommand) {
      return s.execCommand(providerArgs);
    }
    if (s.exec) {
      const r = (await s.exec(providerArgs)) as { stdout?: string; output?: string };
      return r.stdout ?? r.output ?? "";
    }
    throw new RoutingUnsupportedError("execCommand", this.cached?.kind ?? "unknown");
  }

  /**
   * Env-file delivery (design §10.3 step 5) for one command carrying resolved
   * references: write `export OPENGENI_SECRET_n=…` lines to a 0600 file under
   * the attempt's 0700 secret directory through a writer whose bytes never
   * pass through argv or command text, then prefix the command to source and
   * delete it. Returns `args` unchanged for every other command (DL-8).
   */
  private async withSecretEnvFile(
    session: RoutableBackendSession,
    backend: ResolvedActiveBackend,
    args: unknown,
  ): Promise<unknown> {
    if (!args || typeof args !== "object") return args;
    const cmd = (args as { cmd?: unknown }).cmd;
    const carry = secretExecCarryFor(cmd);
    if (!carry || typeof cmd !== "string") return args;
    // Record before the first write, including a partially failed delivery.
    this.noteSecretScope(session, carry.scope);
    const writer: SecretFileWriter = async (file) =>
      await withoutProviderCommandHandle(() =>
        writeSecretFileOnBackend(session, file, backend.kind),
      );
    let command = cmd;
    let env: Record<string, string> = {};
    if (carryHasReferences(carry)) {
      // Managed sandboxes run commands through POSIX sh. A carry the tool
      // wrapper could not splice (no turn-cancellation wrapper) is spliced here.
      const spliced = spliceCarry(carry, "posix");
      command = carry.spliced ? cmd : cmd.split(carry.command).join(spliced.text);
      env = await secretExecEnvironment(carry, spliced, writer);
    }
    // Credential profile variables ride the same file, ahead of the command,
    // so variables the command sets itself still win.
    const envFile = secretEnvFilePath(carry.scope);
    const content = new TextEncoder().encode(
      secretEnvFileContent(env, profileEnvironmentOf(carry)),
    );
    if (!carryHasReferences(carry)) {
      // Profile variables only: a sandbox that cannot receive the file (a
      // backend without private writes, or a failed write) runs the command
      // without them. A profile never fails a command. Attempt-end cleanup
      // covers the scope even if a write fails part-way.
      try {
        await writer({ path: envFile, content });
      } catch {
        if (!this.profileDeliveryNoted.has(carry.scope)) {
          this.profileDeliveryNoted.add(carry.scope);
          carry.deliveryNotes?.push(
            "credential profile not applied: this sandbox could not receive it",
          );
        }
        return args;
      }
      return { ...(args as Record<string, unknown>), cmd: withSecretEnvFilePrefix(cmd, envFile) };
    }
    await writer({ path: envFile, content });
    return { ...(args as Record<string, unknown>), cmd: withSecretEnvFilePrefix(command, envFile) };
  }

  /** Write attempt-scoped secret files (apply_patch / view_image `secretfile`). */
  async writeSecretFiles(
    scope: string,
    files: ReadonlyArray<{ path: string; content: Uint8Array }>,
  ): Promise<void> {
    await this.dispatch("writeSecretFiles", false, async (session, backend) => {
      this.noteSecretScope(session, scope);
      for (const file of files) {
        await withoutProviderCommandHandle(() =>
          writeSecretFileOnBackend(session, file, backend.kind),
        );
      }
    });
  }

  /**
   * Write one file of the secret leak guard's ledger (docs/secrets.md,
   * "Keeping values out of commits"). Like a secret file it is private, but
   * it belongs to no attempt scope, so attempt-end cleanup keeps it.
   */
  async writeSecretLedger(file: { path: string; content: Uint8Array }): Promise<void> {
    await this.dispatch("writeSecretLedger", false, async (session, backend) => {
      await withoutProviderCommandHandle(() =>
        writeSecretFileOnBackend(session, file, backend.kind),
      );
    });
  }

  private noteSecretScope(session: RoutableBackendSession, scope: string): void {
    let scopes = this.secretScopes.get(session);
    if (!scopes) this.secretScopes.set(session, (scopes = new Set()));
    scopes.add(scope);
  }

  /**
   * Remove private files on each backend that received them. No routing,
   * provisioning, or workspace capture admission: these paths are outside the
   * workspace, and an ended attempt must not recover/clean a successor's route.
   * A no-op when nothing was written; failed targets remain retryable.
   */
  async clearSecretFilesForAttempt(scope?: string): Promise<void> {
    const targets = [...this.secretScopes].flatMap(([session, scopes]) =>
      [...scopes]
        .filter((entry) => scope === undefined || entry === scope)
        .map((entry) => ({ session, scopes, entry })),
    );
    await Promise.all(
      targets.map(async ({ session, scopes, entry }) => {
        if (session.clearSecretFilesForAttempt) {
          await session.clearSecretFilesForAttempt(entry);
        } else {
          await withoutProviderCommandHandle(async () => {
            const result = await executeSynchronousCommand(session as ChannelASession, {
              cmd: clearSecretFilesCommand(entry),
              yieldTimeMs: 30_000,
              maxOutputTokens: 1_000,
            });
            if (result.exitCode !== 0) throw new Error("secret file cleanup failed");
          });
        }
        scopes.delete(entry);
        if (scopes.size === 0) this.secretScopes.delete(session);
      }),
    );
  }

  /** Connected machines deliver natively (their own session writes any
   * `{{secretfile:…}}`); remember the scope so attempt-end cleanup reaches it. */
  private noteNativeSecretScope(session: RoutableBackendSession, args: unknown): void {
    const cmd = args && typeof args === "object" ? (args as { cmd?: unknown }).cmd : undefined;
    const carry = secretExecCarryFor(cmd);
    if (
      carry?.tokens.some(
        (token) => token.type === "reference" && token.reference.kind === "secretfile",
      )
    ) {
      this.noteSecretScope(session, carry.scope);
    }
  }

  /** Channel-A control-plane reads must not contend with durable workspace
   * capture admission, but provider sessions must receive only provider args. */
  async execReadOnly(
    args: ChannelAExecArgs,
    runner: SynchronousCommandRunner = executeSynchronousCommand,
  ): Promise<ChannelAExecResult> {
    return await this.dispatch("execReadOnly", false, async (s) => {
      // Includes SDK-local Modal setup aliases, which have no retained route.
      // The entire wait stays on this backend before pointer validation.
      return await withoutProviderCommandHandle(() => runner(s as ChannelASession, args));
    });
  }

  async writeStdin(args: unknown): Promise<string> {
    const providerSessionId = providerSessionIdFromArgs(args);
    let unattached = false;
    if (providerSessionId !== null && !this.retainedProcesses.has(providerSessionId))
      unattached = !(await this.attachSessionProcess(providerSessionId));
    if (providerSessionId !== null && this.retainedProcesses.has(providerSessionId)) {
      try {
        return await this.dispatchProcessMutation(args);
      } catch (error) {
        // The SDK's write_stdin tool has no configurable errorFunction. Render
        // genuine routing uncertainty here, before its generic retry advice.
        // Direct/control methods still throw; this is not an output receipt or
        // terminal proof and cannot acknowledge bytes or release the writer.
        if (isRoutingMutationOutcomeUnknownError(error))
          return renderRoutingMutationOutcomeUnknownToolResult(error);
        throw error;
      }
    }
    return this.dispatch("writeStdin", true, async (s) => {
      if (!s.writeStdin) {
        throw new RoutingUnsupportedError("writeStdin", this.cached?.kind ?? "unknown");
      }
      // A supervised handle this session does not own as a running background
      // command (settled, reaped, another route) must never be read around
      // the durable capture path: report it lost, exactly as the SDK would.
      if (
        unattached &&
        providerSessionId !== null &&
        this.deps.findSessionProcess &&
        hasDurableShellProcesses(s) &&
        s.isDurableProcessHandle(providerSessionId)
      )
        return durableProcessLostResult(providerSessionId);
      return s.writeStdin(await withSecretStdin(args));
    });
  }

  /** Capture the exact pinned adapter's observation contract before a terminal
   * write removes its route. This is not process completion or liveness proof. */
  retainedProcessHasTypedHandleLoss(providerSessionId: number): boolean {
    const record = this.retainedProcesses.get(providerSessionId);
    return record !== undefined && hasTypedExecHandleLoss(record.backend.session);
  }

  /** Whether a positive provider session locator is still pinned to the exact
   * backend that yielded it. This synchronous probe is used only to select the
   * process-aware routing surface; it is not itself durable authority. */
  hasRetainedProcess(providerSessionId: number): boolean {
    return (
      positiveProviderSessionId(providerSessionId) !== null &&
      this.retainedProcesses.has(providerSessionId)
    );
  }

  /** A reaper may have settled the command while a local capture/control receipt
   * remained pending. Cleanup may consume that same durable proof without
   * replaying a provider operation or accepting pending output into the model. */
  async reconcileRetainedProcess(providerSessionId: number): Promise<boolean> {
    const record = this.retainedProcesses.get(providerSessionId);
    if (!record || !this.deps.isProcessSettled) return false;
    if (!(await this.deps.isProcessSettled({ backend: record.backend, process: record.process })))
      return false;
    // Do not erase a rival route installed while the durable read was pending.
    if (this.retainedProcesses.get(providerSessionId) !== record) return false;
    this.retainedProcesses.delete(providerSessionId);
    return true;
  }

  /** Docker and local commands run under the in-sandbox supervisor, whose
   * handles any later session object for the same container or workspace can
   * reach, so they become session background commands like Modal's. The SDK's
   * own in-memory handles (a `runAs` command, a sandbox without the
   * supervisor's tools) address one worker session object and stay turn-owned
   * until terminal or turn finalization. */
  canAdoptRetainedProcessAsBackgroundCommand(providerSessionId: number): boolean {
    const record = this.retainedProcesses.get(providerSessionId);
    if (
      record === undefined ||
      isNativeSynchronousCommandHandle(record.backend.session, providerSessionId)
    )
      return false;
    // The routing kind is the SDK client id, which is `unix_local` for the
    // local backend; compare the Opengeni backend it names.
    const backend = sandboxBackendForSdkBackendId(record.backend.kind) ?? record.backend.kind;
    if (backend !== "local" && backend !== "docker") return true;
    const session = record.backend.session;
    return hasDurableShellProcesses(session) && session.isDurableProcessHandle(providerSessionId);
  }

  /** Rebind a session background command started by an earlier turn, so this
   * turn reads and writes it through the same process-aware path (durable
   * output capture, process-scoped stdin admission) as the turn that started
   * it. It stays session-owned: this turn neither adopts nor finalizes it.
   * Returns false, changing nothing, when the handle is not such a command. */
  async attachSessionProcess(providerSessionId: number): Promise<boolean> {
    if (positiveProviderSessionId(providerSessionId) === null) return false;
    if (this.retainedProcesses.has(providerSessionId)) return true;
    if (!this.deps.findSessionProcess) return false;
    const found = await this.deps.findSessionProcess(providerSessionId);
    if (!found || found.process.providerSessionId !== providerSessionId) return false;
    // A concurrent call may have attached it while the lookup was pending.
    if (this.retainedProcesses.has(providerSessionId)) return true;
    // A lazily provisioned turn starts on a placeholder backend; the exact
    // home it resolves to is the only backend such a command may bind to.
    let seed = this.deps.defaultResolved;
    if (seed?.leaseEpoch === undefined || seed.providerInstanceId === undefined) {
      try {
        const resolved = await this.resolve();
        if (resolved.sandboxId === null) seed = resolved;
      } catch {
        return false;
      }
      if (this.retainedProcesses.has(providerSessionId)) return true;
    }
    try {
      this.bindDurableRetainedProcess(found, seed);
    } catch {
      return false;
    }
    const record = this.retainedProcesses.get(providerSessionId);
    if (!record) return false;
    record.backgroundAdoption = Promise.resolve();
    return true;
  }

  /** Return only Opengeni's durable UUID + provider locator. Backend/session
   * objects remain private so a caller cannot forge route authority from this
   * diagnostic handoff. */
  retainedProcessIdentity(providerSessionId: number): RoutingRetainedProcess | null {
    const record = this.retainedProcesses.get(providerSessionId);
    return record ? { ...record.process } : null;
  }

  async refreshOwnedCommand(commandId: string): Promise<boolean> {
    for (const record of this.retainedProcesses.values()) {
      if (record.process.id !== commandId || !record.backgroundAdoption) continue;
      await this.writeStdinForProcessControl({
        sessionId: record.process.providerSessionId,
        chars: "",
        // A near-zero provider long-poll can expire before even an already
        // completed command's terminal batch is delivered. Use the ordinary
        // bounded command-read window; never infer completion from silence.
        yieldTimeMs: 250,
      });
      return true;
    }
    // Only already-resolved live backends: never consult the active pointer or
    // create a provider session in response to a command UUID.
    for (const backend of this.commandOwnerBackends) {
      if (await backend.refreshOwnedCommand?.(commandId)) return true;
    }
    return false;
  }

  /** Make a retained process session-owned before exposing its live locator.
   * Provider yield alone is not adoption: short commands can still finish and
   * return inline during the model-facing eager-wait window. */
  async adoptRetainedProcessAsBackgroundCommand(
    providerSessionId: number,
    command?: string,
    processGroupMarker?: string,
  ): Promise<void> {
    const record = this.retainedProcess(providerSessionId);
    if (!this.canAdoptRetainedProcessAsBackgroundCommand(providerSessionId)) {
      throw new RoutingUnsupportedError("backgroundCommandAdoption", record.backend.kind);
    }
    await this.ensureParentPromotion(record);
    if (!this.deps.adoptProcessAsBackgroundCommand) {
      throw new RoutingMutationOutcomeUnknownError(
        "backgroundCommandAdoption",
        `Retained provider session ${providerSessionId} has no durable session-adoption authority`,
        { retainedProcess: record.process },
      );
    }
    await this.captureRetainedOutput(record);
    // A supervised Modal command is stopped through its native supervisor, so
    // its marker is not kept. Only the Modal supervised locator is recognised
    // here; for anything else the reconciler's own supervised-cancel check
    // decides, and runs the marker stop only when that did not happen.
    const supervised =
      record.process.providerCommand?.kind === "modal-router-v1" &&
      Boolean(record.process.providerCommand.supervision);
    record.backgroundAdoption ??= this.deps.adoptProcessAsBackgroundCommand({
      backend: record.backend,
      process: record.process,
      command,
      ...(processGroupMarker && !supervised ? { processGroupMarker } : {}),
    });
    try {
      await record.backgroundAdoption;
    } catch (error) {
      record.backgroundAdoption = null;
      throw new RoutingMutationOutcomeUnknownError(
        "backgroundCommandAdoption",
        `Retained provider session ${providerSessionId} could not transfer to session background ownership`,
        { cause: error, retainedProcess: record.process },
      );
    }
  }

  /** Model/user-visible stdin is a distinct workspace mutation admission under
   * the durable retained-process holder. It never re-reads the active pointer. */
  async writeStdinForProcessMutation(args: unknown): Promise<string> {
    return await this.dispatchProcessMutation(args);
  }

  supportsCommandInput(providerSessionId: number): boolean {
    const record = this.retainedProcess(providerSessionId);
    return (
      record.backend.kind !== "selfhosted" &&
      !isNativeSynchronousCommandHandle(record.backend.session, providerSessionId) &&
      typeof record.backend.session.writeStdin === "function"
    );
  }

  /** Cancellation and drain polling are control operations. They stay pinned to
   * the process backend and may prove terminal state, but never advance the
   * workspace generation. */
  async writeStdinForProcessControl(args: unknown): Promise<string> {
    return await this.dispatchProcessControl(args);
  }

  async cancelSupervisedCommand(
    providerSessionId: number,
    reason: "provider_deadline" | "explicit_stop",
  ): Promise<boolean> {
    const record = this.retainedProcesses.get(providerSessionId);
    if (
      record &&
      hasDurableShellProcesses(record.backend.session) &&
      record.backend.session.isDurableProcessHandle(providerSessionId)
    ) {
      await this.ensureParentPromotion(record);
      const stop = record.backend.session.stopDurableProcess;
      return await this.withProviderCallAdmission(
        "stopDurableProcess",
        async () => await stop.call(record.backend.session, providerSessionId),
      );
    }
    if (
      !record ||
      record.process.providerCommand?.kind !== "modal-router-v1" ||
      !record.process.providerCommand.supervision
    )
      return false;
    await this.ensureParentPromotion(record);
    if (!record.backend.session.cancelSupervisedCommand)
      throw new Error("Supervised command control is unavailable");
    const cancel = record.backend.session.cancelSupervisedCommand;
    return await this.withProviderCallAdmission(
      "cancelSupervisedCommand",
      async () => await cancel.call(record.backend.session, providerSessionId, reason),
    );
  }

  /** Empty-input eager reads belong to the model's foreground wait, while
   * cancellation/drain reads use the non-observing control method above. */
  async writeStdinForProcessRead(args: unknown): Promise<string> {
    const chars =
      args && typeof args === "object" ? (args as { chars?: unknown }).chars : undefined;
    if (chars !== undefined && chars !== "") {
      throw new Error("Command reads cannot send stdin; use the command input capability");
    }
    return await this.dispatchProcessControl(args, true);
  }

  /** Run a PID/PGID marker or signal helper on the retained process's exact
   * backend. The helper is control-plane work and therefore has no workspace
   * mutation admission of its own. */
  async execCommandForProcessControl(providerSessionId: number, args: unknown): Promise<string> {
    const exactProviderSessionId = positiveProviderSessionId(providerSessionId);
    if (exactProviderSessionId === null) throw new RoutingRetainedProcessNotFoundError(-1);
    const record = this.retainedProcess(exactProviderSessionId);
    if (
      record.process.providerCommand?.kind === "modal-router-v1" &&
      record.process.providerCommand.supervision
    )
      throw new Error(
        "Legacy process helpers are unavailable for a supervised command; use its native control protocol",
      );
    const priorTerminal = await this.flushPendingProcessMutation(record);
    if (priorTerminal !== null) return priorTerminal;
    if (record.pendingTerminal) {
      const terminal = record.pendingTerminal;
      await this.settleRetainedProcess(record, terminal.proof, terminal.result);
      return terminal.result;
    }
    await this.ensureParentPromotion(record);
    const execCommand = record.backend.session.execCommand;
    if (execCommand) {
      return await this.invokeProviderOperation("execCommand", record.backend, () =>
        withoutNativeSynchronousCommandCollection(() =>
          execCommand.call(record.backend.session, args),
        ),
      );
    }
    const exec = record.backend.session.exec;
    if (exec) {
      return formatExecResult(
        await this.invokeProviderOperation("execCommand", record.backend, () =>
          withoutNativeSynchronousCommandCollection(() => exec.call(record.backend.session, args)),
        ),
      );
    }
    throw new RoutingUnsupportedError("execCommand", record.backend.kind);
  }

  async cancelExecCommand(opId: string): Promise<boolean> {
    return await this.dispatch("cancelExecCommand", false, async (session) => {
      if (!session.cancelExecCommand) return false;
      return await session.cancelExecCommand(opId);
    });
  }

  async cancelPendingExecCommand(): Promise<void> {
    await this.dispatch("cancelPendingExecCommand", false, async (session) => {
      // Only Modal needs a command-router rotation. Other providers keep their
      // ordinary marker helper path and must not be turned into a retry loop.
      if (!session.cancelPendingExecCommand) return;
      await session.cancelPendingExecCommand();
    });
  }
}

/**
 * ONE stable session-shaped object the SDK binds to. Every method re-reads the
 * pointer, resolves the active backend (cached by epoch), and dispatches. A
 * stale-epoch fence (the pointer moved mid-op) re-resolves and retries.
 *
 * The proxy implements ALL of the consumed surface so the SDK (which binds method
 * presence ONCE) always sees `exec`/`readFile`/`resolveExposedPort`/… present. If
 * the CURRENTLY-active backend lacks a method, the proxy applies the natural
 * fallback (`exec`→`execCommand`) or throws `RoutingUnsupportedError` — degrade is
 * a value, not a crash.
 *
 * `state` is a STABLE getter so a consumer reading `session.state` (channel-a's
 * `readInstanceId`, the docker-network decoration) gets a coherent snapshot of the
 * currently-active backend without a method call.
 */
export class RoutingSandboxSession extends RoutingCommands implements RoutableBackendSession {
  async readFile(args: unknown): Promise<string | Uint8Array> {
    return this.dispatch("readFile", false, async (s) => {
      if (!s.readFile) {
        throw new RoutingUnsupportedError("readFile", this.cached?.kind ?? "unknown");
      }
      return s.readFile(args);
    });
  }

  /** Resolve the FileSystem root from the exact backend selected for this call.
   * Channel A uses this authority to validate canonical absolute paths without
   * teaching the renderer or host about provider-specific filesystem layouts. */
  async fileSystemAuthority(): Promise<{
    root: string;
    activeEpoch: number;
    backendKind: string;
  }> {
    const backend = await this.resolve();
    const state = backend.session.state as { manifest?: { root?: unknown } } | undefined;
    const manifestRoot = state?.manifest?.root;
    if (typeof manifestRoot === "string" && isConnectedMachineAbsolutePath(manifestRoot)) {
      return {
        root: resolveConnectedMachinePath(manifestRoot, undefined),
        activeEpoch: backend.activeEpoch ?? 0,
        backendKind: backend.kind,
      };
    }
    const descriptor =
      CAPABILITY_DESCRIPTORS[backend.kind as SandboxBackend] ??
      Object.values(CAPABILITY_DESCRIPTORS).find(
        (candidate) => candidate.backendId === backend.kind,
      );
    if (!descriptor) {
      throw new RoutingUnsupportedError("fileSystemRoot", backend.kind);
    }
    return {
      root: descriptor.workspaceRoot,
      activeEpoch: backend.activeEpoch ?? 0,
      backendKind: backend.kind,
    };
  }

  async fileSystemRoot(): Promise<string> {
    return (await this.fileSystemAuthority()).root;
  }

  async writeFile(args: unknown): Promise<unknown> {
    return this.dispatch("writeFile", true, async (s) => {
      if (!s.writeFile) {
        throw new RoutingUnsupportedError("writeFile", this.cached?.kind ?? "unknown");
      }
      return s.writeFile(args);
    });
  }

  /** Stage one bounded controller-owned file outside /workspace without
   * pretending that control-plane bookkeeping mutated the workspace. */
  async writePlacementPrivate(args: unknown): Promise<unknown> {
    const input = placementPrivateWrite(args);
    return this.dispatch("writePlacementPrivate", false, async (session, backend) => {
      return await withoutProviderCommandHandle(() =>
        writePlacementPrivateOnBackend(session, input, backend.kind),
      );
    });
  }

  /** Delete only an Opengeni placement-private staging file. This narrow
   * control operation cannot be repurposed into a generic mutation bypass. */
  async deletePlacementPrivate(path: string, runAs?: string): Promise<void> {
    const privatePath = placementPrivatePath(path);
    await this.dispatch("deletePlacementPrivate", false, async (session, backend) => {
      await withoutProviderCommandHandle(() =>
        deletePlacementPrivateOnBackend(session, privatePath, runAs, backend.kind),
      );
    });
  }

  /** Keep private download authority and its consuming import on one exact
   * backend. A pointer move during the callback is handled by the enclosing
   * mutation settlement; the operation is never replayed onto another route. */
  async importWorkspaceFileOnResolvedBackend(
    input: ChannelARoutedWorkspaceImportRequest,
  ): Promise<WorkspaceFileImportReceipt | WorkspaceTransferRunning> {
    return await this.dispatch("importWorkspaceFile", true, async (session, backend) => {
      const channel = new SandboxChannelAService({
        session: this.synchronousCompositeSession(session, backend),
        workspaceRoot: input.workspaceRoot,
        ...(backend.kind === "selfhosted"
          ? { providerPathMode: "workspace-relative" as const }
          : {}),
        revision: input.revision,
        ...(input.runAs ? { runAs: input.runAs } : {}),
      });
      // A download still moving after `waitMs` returns its progress; the next
      // call for the same operation joins it.
      const step = await channel.beginWorkspaceFileImport(input.request, {
        ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
        ...(input.keepResult ? { keepResult: true } : {}),
        ...(input.alreadySaved ? { alreadySaved: input.alreadySaved } : {}),
      });
      if (input.waitMs === undefined && step.state !== "completed") {
        throw new ChannelAUnavailableError("Workspace file import did not finish.");
      }
      return step.state === "completed" ? step.receipt : step;
    });
  }

  /** Keep every exact file in one logical attachment envelope on the same
   * backend and under one mutation admission/settlement. A pointer move rejects
   * the complete batch output as outcome-unknown; no attachment is replayed on
   * the new route. */
  async importWorkspaceFilesOnResolvedBackend(
    input: ChannelARoutedWorkspaceImportBatchRequest,
  ): Promise<readonly WorkspaceFileImportReceipt[]> {
    return await this.dispatch("importWorkspaceFiles", true, async (session, backend) => {
      const channel = new SandboxChannelAService({
        session: this.synchronousCompositeSession(session, backend),
        workspaceRoot: input.workspaceRoot,
        ...(backend.kind === "selfhosted"
          ? { providerPathMode: "workspace-relative" as const }
          : {}),
        revision: input.revision,
        ...(input.runAs ? { runAs: input.runAs } : {}),
      });
      return await channel.importWorkspaceFiles(input.requests);
    });
  }

  private synchronousCompositeSession(
    session: RoutableBackendSession,
    backend: ResolvedActiveBackend,
  ): ChannelASession {
    const privateSession = withPlacementPrivateControl(session, backend.kind);
    const admittedCompositeMutation = admittedProviderCommandHandle() !== undefined;
    const composite = new Proxy(privateSession, {
      get: (target, property) => {
        if (property === "execReadOnly")
          return (
            args: ChannelAExecArgs,
            runner: SynchronousCommandRunner = executeSynchronousCommand,
          ) => withoutProviderCommandHandle(() => runner(target, args));
        if (property === "execSynchronous" && admittedCompositeMutation)
          return (
            args: ChannelAExecArgs,
            runner: SynchronousCommandRunner = executeSynchronousCommand,
          ) => this.execSynchronousOnBackend(args, runner, backend);
        // A transfer job started inside an admitted composite import is
        // retained on the same exact backend, under its own child admission.
        if (property === "execRetainedJob" && admittedCompositeMutation)
          return (args: ChannelAExecArgs, options?: WorkspaceTransferJobOptions) =>
            this.execRetainedJobOnBackend(args, backend, options);
        // Outside one (a Connected Machine or compute backend never has a
        // provider command handle, so its composite is never "admitted"),
        // the physical session's own internal custody, which yields and never
        // waits for the transfer. Only a managed session lacks it, and its
        // native exec yields by itself (see launchWorkspaceTransferJob).
        if (property === "execRetainedJob") {
          const own = Reflect.get(target, property, target) as unknown;
          return typeof own === "function" ? own.bind(target) : undefined;
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    // Runners receive this view, but provider output is collected on the
    // physical backend session it forwards to.
    return shareNativeSynchronousCollection(composite, session);
  }

  /** Inspect an exact-file envelope on one resolved backend without entering
   * mutation admission or staging private source authority. */
  async inspectWorkspaceFilesOnResolvedBackend(
    input: ChannelARoutedWorkspaceImportBatchRequest,
  ): Promise<readonly WorkspaceFileImportReceipt[] | null> {
    return await this.dispatch("inspectWorkspaceFiles", false, async (session, backend) => {
      const channel = new SandboxChannelAService({
        session: this.synchronousCompositeSession(session, backend),
        workspaceRoot: input.workspaceRoot,
        ...(backend.kind === "selfhosted"
          ? { providerPathMode: "workspace-relative" as const }
          : {}),
        revision: input.revision,
        ...(input.runAs ? { runAs: input.runAs } : {}),
      });
      return await channel.inspectWorkspaceFiles(input.requests);
    });
  }

  async listDir(args: unknown, runner?: SynchronousCommandRunner): Promise<unknown> {
    return this.dispatch("listDir", false, async (s) => {
      if (!s.listDir) {
        throw new RoutingUnsupportedError("listDir", this.cached?.kind ?? "unknown");
      }
      return await withoutProviderCommandHandle(() => s.listDir!(args, runner));
    });
  }

  async pathExists(path: string, runAs?: string): Promise<boolean> {
    return this.dispatch("pathExists", false, async (s) => {
      if (!s.pathExists) {
        throw new RoutingUnsupportedError("pathExists", this.cached?.kind ?? "unknown");
      }
      return s.pathExists(path, runAs);
    });
  }

  async viewImage(args: unknown): Promise<unknown> {
    return this.dispatch("viewImage", false, async (s) => {
      if (!s.viewImage) {
        throw new RoutingUnsupportedError("viewImage", this.cached?.kind ?? "unknown");
      }
      return s.viewImage(args);
    });
  }

  async materializeEntry(args: unknown): Promise<void> {
    return this.dispatch("materializeEntry", true, async (s, backend) => {
      if (!s.materializeEntry) {
        throw new RoutingUnsupportedError("materializeEntry", this.cached?.kind ?? "unknown");
      }
      await s.materializeEntry(args);

      // The local Docker SDK materializes through a host path and then bind-mounts
      // that path into the sandbox. A containerized worker using the host Docker
      // socket can otherwise write into its own container layer while the sandbox
      // sees a different, empty host directory. `pathExists()` and `readFile()` on
      // that SDK session inspect the worker-side path, so only a command executed
      // inside the actual sandbox proves the materialized path is usable by the
      // agent. Never report successful materialization on a split workspace.
      const path =
        args && typeof args === "object" && typeof (args as { path?: unknown }).path === "string"
          ? (args as { path: string }).path
          : null;
      // A connected machine intentionally treats manifest materialization as a
      // no-op: its filesystem is user-owned and is not a platform staging
      // target. Do not reinterpret that documented contract as a failed write.
      // Provider-managed sandboxes still need the in-provider visibility proof.
      if (path && backend.kind !== "selfhosted") {
        await assertProviderCanSeeMaterializedPath(s, path);
      }
    });
  }

  /** PTY support reflects the LAST-resolved backend (a synchronous probe; the SDK
   *  reads it to decide if the terminal is interactive). It cannot re-read the
   *  pointer (synchronous), so it answers from the last resolve — coherent with
   *  the resolve the surrounding op already performed. Defaults false before the
   *  first resolve. */
  supportsPty(): boolean {
    const s = (this.lastResolved ?? this.deps.defaultResolved)?.session;
    return Boolean(s?.supportsPty?.());
  }

  /** Resolve cancellation from the physical backend, not this proxy's
   * unconditional forwarding methods. Before a lazy first operation the proxy
   * exposes cancelExecCommand structurally and its synchronous PTY probe may be
   * only a binding-time hint; combining those two facts would misclassify Modal
   * as a connected-machine op stream and leave its process uncancellable. */
  async commandCancellationTransport(): Promise<"remote_operation" | "shell_session"> {
    const backend = await this.resolve();
    if (backend.session.commandCancellationTransport) {
      return await backend.session.commandCancellationTransport();
    }
    return typeof backend.session.cancelExecCommand === "function" &&
      backend.session.supportsPty?.() === false
      ? "remote_operation"
      : "shell_session";
  }

  /** A route proxy must wait for the exact command dispatch to bind its
   * provider session before sending remote cancellation or observation calls. */
  requiresPinnedRemoteOperationControl(): boolean {
    return true;
  }

  /** createEditor is a synchronous factory in the SDK surface. The SDK's filesystem
   *  capability calls it ONCE at tool-BIND time — `FilesystemCapability.tools()`,
   *  every turn, before any tool runs — and throws "Filesystem sandbox sessions must
   *  provide createEditor()" if it returns falsy. When a backend is already resolved
   *  (eager/selfhosted routing) we bind to its editor directly, byte-for-byte as
   *  before. But under LAZY provisioning the backend is not established yet
   *  (defaultResolved is the synthetic unprovisioned session with no editor), so a
   *  direct delegate returns undefined and every lazy turn would die at bind. Return a
   *  LAZY EDITOR PROXY instead: a non-null editor whose async ops resolve the active
   *  backend (establishing the box on first use, via `dispatch`) and delegate to its
   *  real editor — mirroring how this proxy defers exec/readFile. Even when an
   *  eager editor already exists, returning it directly would bypass per-edit
   *  route resolution and mutation-generation admission, so every editor is
   *  represented by this dispatching proxy. */
  createEditor(runAs?: string): unknown {
    const op =
      (name: "createFile" | "updateFile" | "deleteFile") =>
      (operation: unknown, context?: unknown): Promise<unknown> =>
        this.dispatch(`editor.${name}`, true, async (s) => {
          const editor = s.createEditor?.(runAs) as
            | Record<string, (operation: unknown, context?: unknown) => Promise<unknown>>
            | undefined;
          if (!editor?.[name]) {
            throw new RoutingUnsupportedError(`editor.${name}`, this.cached?.kind ?? "unknown");
          }
          return editor[name](operation, context);
        });
    return {
      createFile: op("createFile"),
      updateFile: op("updateFile"),
      deleteFile: op("deleteFile"),
    };
  }

  async resolveExposedPort(port: number): Promise<ExposedPortEndpoint> {
    return this.dispatch("resolveExposedPort", false, async (s) => {
      if (!s.resolveExposedPort) {
        throw new RoutingUnsupportedError("resolveExposedPort", this.cached?.kind ?? "unknown");
      }
      return s.resolveExposedPort(port);
    });
  }

  /** Serialize the active backend's session state. Used by the resume-by-id seam
   *  to fold the live box onto the lease. Dispatches to the active backend. */
  async serializeSessionState(): Promise<unknown> {
    return this.dispatch("serializeSessionState", false, async (s) => {
      if (!s.serializeSessionState) {
        // No-op for a backend with no serializable state (selfhosted state is
        // re-addressed, not snapshotted) — surface undefined, not an error.
        return undefined;
      }
      return s.serializeSessionState();
    });
  }

  /** Force a resolve (priming the proxy before the first op so `state`/`supportsPty`
   *  read a real backend). Optional — every op resolves lazily anyway. */
  async prime(): Promise<ResolvedActiveBackend> {
    return this.resolve();
  }
}

const MATERIALIZED_PATH_MARKER = "__OPENGENI_MATERIALIZED_PATH_VISIBLE__";

async function assertProviderCanSeeMaterializedPath(
  session: RoutableBackendSession,
  path: string,
): Promise<void> {
  if (session.verifyMaterializedPath) {
    return session.verifyMaterializedPath(path, providerManifestRoot(session) ?? "/workspace");
  }
  const command = `test -e ${shellSingleQuote(path)} && printf %s ${shellSingleQuote(
    MATERIALIZED_PATH_MARKER,
  )}`;
  const args = {
    cmd: command,
    workdir: providerManifestRoot(session) ?? "/workspace",
    shell: "sh",
    login: false,
    tty: false,
  };
  let output: string;
  let result: unknown;
  if (!session.execCommand && !session.exec) {
    throw new RoutingUnsupportedError("materializeEntry.verify", "unknown");
  }
  try {
    result = session.execCommand ? await session.execCommand(args) : await session.exec!(args);
  } catch (cause) {
    retainMaterializationVerificationDiagnostic(cause, {
      reason: "command_error",
      path,
      workdir: args.workdir,
      command,
      output: null,
      exitCode: null,
      providerSessionId: null,
      causeMessage: errorMessage(cause),
    });
    throw cause;
  }
  try {
    output = formatExecResult(result);
  } catch (cause) {
    const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    const returnedOutput = [record.output, record.stderr, record.stdout]
      .filter((value): value is string => typeof value === "string")
      .join("\n");
    throw new SandboxMaterializationVerificationError({
      reason: "invalid_response",
      path,
      workdir: args.workdir,
      command,
      output: returnedOutput || null,
      exitCode: null,
      providerSessionId: null,
      causeMessage: errorMessage(cause),
    });
  }
  const status = parseExecResponseBanner(output);
  const markerPresent = stripExecBanner(output).includes(MATERIALIZED_PATH_MARKER);
  if (
    markerPresent &&
    (status.kind === "absent" || (status.kind === "exited" && status.exitCode === 0))
  ) {
    return;
  }
  const reason: MaterializationFailureReason =
    status.kind === "running"
      ? "command_pending"
      : status.kind === "exited" && status.exitCode === 1
        ? "path_not_visible"
        : status.kind === "exited" && status.exitCode !== 0
          ? "command_failed"
          : "invalid_response";
  throw new SandboxMaterializationVerificationError({
    reason,
    path,
    workdir: args.workdir,
    command,
    output,
    exitCode: status.kind === "exited" ? status.exitCode : null,
    providerSessionId: status.kind === "running" ? status.sessionId : null,
  });
}

function providerManifestRoot(session: RoutableBackendSession): string | null {
  const root = (
    session.state as
      | {
          manifest?: {
            root?: unknown;
          };
        }
      | undefined
  )?.manifest?.root;
  return typeof root === "string" && root.length > 0 ? root : null;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function placementPrivatePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < "/tmp/opengeni-private/x".length ||
    value.length > 4_096 ||
    !value.startsWith("/tmp/opengeni-private/") ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new TypeError("placement-private path is invalid");
  }
  return value;
}

function placementPrivateWrite(value: unknown): {
  path: string;
  content: string | Uint8Array;
  createParents: boolean;
  runAs?: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("placement-private write is invalid");
  }
  const input = value as {
    path?: unknown;
    content?: unknown;
    createParents?: unknown;
    runAs?: unknown;
  };
  const content = input.content;
  if (
    (typeof content !== "string" && !(content instanceof Uint8Array)) ||
    (typeof content === "string" ? Buffer.byteLength(content) : content.byteLength) > 128 * 1_024
  ) {
    throw new TypeError("placement-private content is invalid");
  }
  if (input.createParents !== undefined && typeof input.createParents !== "boolean") {
    throw new TypeError("placement-private createParents is invalid");
  }
  if (
    input.runAs !== undefined &&
    (typeof input.runAs !== "string" || input.runAs.length < 1 || input.runAs.length > 256)
  ) {
    throw new TypeError("placement-private runAs is invalid");
  }
  return {
    path: placementPrivatePath(input.path),
    content,
    createParents: input.createParents ?? false,
    ...(typeof input.runAs === "string" ? { runAs: input.runAs } : {}),
  };
}

/** Preserve private staging on the already resolved provider. Calling the
 * routing proxy here would re-resolve between staging, import and cleanup. */
function withPlacementPrivateControl(
  session: RoutableBackendSession,
  backendKind: string,
): ChannelASession {
  const view = new Proxy(session, {
    get(target, property) {
      if (property === "writePlacementPrivate") {
        return async (args: unknown) =>
          await withoutProviderCommandHandle(() =>
            writePlacementPrivateOnBackend(target, placementPrivateWrite(args), backendKind),
          );
      }
      if (property === "deletePlacementPrivate") {
        return async (path: string, runAs?: string) =>
          await withoutProviderCommandHandle(() =>
            deletePlacementPrivateOnBackend(target, placementPrivatePath(path), runAs, backendKind),
          );
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ChannelASession;
  return shareNativeSynchronousCollection(view, session);
}

async function writePlacementPrivateOnBackend(
  session: RoutableBackendSession,
  input: ReturnType<typeof placementPrivateWrite>,
  backendKind: string,
): Promise<unknown> {
  if (session.writePlacementPrivate) return await session.writePlacementPrivate(input);
  if (session.writeFile) return await session.writeFile(input);
  return await streamPlacementPrivateFile(session, input, backendKind);
}

/**
 * Write one secret file (0600 under a 0700 directory). Uses the backend's
 * private-file write, else streams the bytes over stdin; never argv, command
 * text, or the workspace `writeFile` path (which providers may record).
 */
async function writeSecretFileOnBackend(
  session: RoutableBackendSession,
  file: { path: string; content: Uint8Array },
  backendKind: string,
): Promise<void> {
  const input = { path: file.path, content: file.content, createParents: true };
  if (session.writePlacementPrivate) {
    await session.writePlacementPrivate(input);
    return;
  }
  if (session.execCommand && session.writeStdin) {
    await streamSecretFile(session, file);
    return;
  }
  throw new RoutingUnsupportedError("writeSecretFile", backendKind);
}

function execExitCode(raw: unknown): { exitCode: number | null; sessionId: number | null } {
  if (typeof raw === "string") {
    const banner = parseExecResponseBanner(raw);
    return banner.kind === "exited"
      ? { exitCode: banner.exitCode, sessionId: null }
      : banner.kind === "running"
        ? { exitCode: null, sessionId: banner.sessionId }
        : { exitCode: null, sessionId: null };
  }
  const result = (raw ?? {}) as { exitCode?: unknown; sessionId?: unknown };
  return {
    exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
    sessionId: typeof result.sessionId === "number" ? result.sessionId : null,
  };
}

/**
 * Stream one private file over a pipe: a bounded read takes exactly the base64
 * payload from stdin, which is decoded into a 0600 temp file and renamed into
 * place. Success is the authenticated exit status alone, so this works on
 * providers that cannot prove complete output collection (local, docker).
 * The bytes never appear in argv or command text. If the payload never fully
 * arrives (a failed or stopped `writeStdin`), the read ends at its limit and
 * the command fails instead of waiting on stdin until the box stops.
 */
async function streamSecretFile(
  session: RoutableBackendSession,
  file: { path: string; content: Uint8Array },
): Promise<void> {
  const payload = Buffer.from(file.content).toString("base64");
  const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
  const temporary = `${file.path}.partial-${crypto.randomUUID()}`;
  // A fresh directory per transfer: staging never writes into or removes
  // anything it did not create.
  const staging = stdinStagingDirectory(file.path);
  const read = boundedStdinReadToFile({
    directory: staging,
    length: payload.length,
    readLimitSeconds: boundedStdinReadLimitSeconds({
      callerWaitMs: SECRET_FILE_STDIN_WRITES * 1_000,
      length: payload.length,
    }),
    failureExitCode: 73,
  });
  const command = [
    "umask 077",
    `mkdir -p -- ${shellSingleQuote(parent)} || exit 70`,
    `chmod 0700 -- ${shellSingleQuote(parent)} || exit 70`,
    "if printf '' | base64 -d >/dev/null 2>&1; then decode_flag=-d",
    "elif printf '' | base64 -D >/dev/null 2>&1; then decode_flag=-D",
    "else exit 69; fi",
    read.script,
    `base64 "$decode_flag" < ${shellSingleQuote(read.file)} > ${shellSingleQuote(temporary)} || { rm -f -- ${shellSingleQuote(temporary)}; rm -rf -- ${shellSingleQuote(staging)}; exit 71; }`,
    `rm -rf -- ${shellSingleQuote(staging)}`,
    `chmod 0600 -- ${shellSingleQuote(temporary)} && mv -f -- ${shellSingleQuote(temporary)} ${shellSingleQuote(file.path)} || { rm -f -- ${shellSingleQuote(temporary)}; exit 72; }`,
  ].join("\n");
  const started = execExitCode(
    await session.execCommand!({
      cmd: command,
      tty: false,
      login: false,
      yieldTimeMs: payload.length === 0 ? 10_000 : 250,
      maxOutputTokens: 200,
    }),
  );
  let status = started.exitCode;
  if (status === null && started.sessionId !== null) {
    let chars = payload;
    for (let attempt = 0; attempt < SECRET_FILE_STDIN_WRITES && status === null; attempt += 1) {
      const step = execExitCode(
        await session.writeStdin!({
          sessionId: started.sessionId,
          chars,
          yieldTimeMs: 1_000,
          maxOutputTokens: 200,
        }),
      );
      chars = "";
      status = step.exitCode;
      if (status === null && step.sessionId === null) break;
    }
  }
  if (status !== 0) throw new Error(`secret file transfer failed (exit ${status ?? "unknown"})`);
}

/** Stdin writes (each yielding up to one second) a secret-file transfer makes
 * before it gives up waiting for the decoder's exit. */
const SECRET_FILE_STDIN_WRITES = 120;

async function deletePlacementPrivateOnBackend(
  session: RoutableBackendSession,
  privatePath: string,
  runAs: string | undefined,
  backendKind: string,
): Promise<void> {
  if (session.deletePlacementPrivate) {
    await session.deletePlacementPrivate(privatePath, runAs);
    return;
  }
  const args = {
    cmd: `rm -f ${shellSingleQuote(privatePath)}`,
    ...(runAs ? { runAs } : {}),
  };
  if (session.exec || session.execCommand) {
    const result = await executeSynchronousCommand(session as ChannelASession, args);
    if (result.exitCode !== 0) throw new Error("placement-private cleanup failed");
    return;
  }
  throw new RoutingUnsupportedError("deletePlacementPrivate", backendKind);
}

/** How long the placement-private transfer's payload write may wait for the
 * decoder; its bounded stdin read allows this plus a margin. */
const PLACEMENT_PRIVATE_STDIN_WAIT_MS = 30_000;

async function streamPlacementPrivateFile(
  session: RoutableBackendSession,
  input: ReturnType<typeof placementPrivateWrite>,
  backendKind: string,
): Promise<void> {
  if ((!session.exec && !session.execCommand) || !session.writeStdin) {
    throw new RoutingUnsupportedError("writePlacementPrivate", backendKind);
  }
  const bytes = typeof input.content === "string" ? Buffer.from(input.content) : input.content;
  const parent = input.path.slice(0, input.path.lastIndexOf("/")) || "/";
  const marker = "__OPENGENI_PLACEMENT_PRIVATE_WRITE_OK__";
  const prelude = [
    "umask 077",
    ...(input.createParents ? [`install -d -m 0700 -- ${shellSingleQuote(parent)}`] : []),
  ];
  if (bytes.byteLength === 0) {
    const result = await executeSynchronousCommand(session as ChannelASession, {
      cmd: [
        ...prelude,
        `: > ${shellSingleQuote(input.path)}`,
        `chmod 0600 -- ${shellSingleQuote(input.path)}`,
        `printf %s ${shellSingleQuote(marker)}`,
      ].join("; "),
      ...(input.runAs ? { runAs: input.runAs } : {}),
      yieldTimeMs: 30_000,
      maxOutputTokens: 1_000,
    });
    if (result.exitCode !== 0 || !result.stdout.includes(marker)) {
      throw new Error("placement-private empty-file transfer failed");
    }
    return;
  }

  const payload = Buffer.from(bytes).toString("base64");
  // A fresh directory per transfer: staging never writes into or removes
  // anything it did not create (for example a neighbouring `<path>.b64`).
  const staging = stdinStagingDirectory(input.path);
  const read = boundedStdinReadToFile({
    directory: staging,
    length: payload.length,
    readLimitSeconds: boundedStdinReadLimitSeconds({
      callerWaitMs: PLACEMENT_PRIVATE_STDIN_WAIT_MS,
      length: payload.length,
    }),
  });
  const command = [
    ...prelude,
    "if base64 --help 2>&1 | grep -q -- '--decode'; then decode_flag=--decode",
    "elif printf '' | base64 -d >/dev/null 2>&1; then decode_flag=-d",
    "elif printf '' | base64 -D >/dev/null 2>&1; then decode_flag=-D",
    "else exit 69; fi",
    // Bounded: a payload that never fully arrives (a failed or stopped
    // writeStdin) ends the command at the limit instead of leaving it
    // waiting on stdin until the box stops.
    read.script,
    `base64 "$decode_flag" < ${shellSingleQuote(read.file)} > ${shellSingleQuote(input.path)}`,
    `rm -rf -- ${shellSingleQuote(staging)}`,
    `chmod 0600 -- ${shellSingleQuote(input.path)}`,
    `printf %s ${shellSingleQuote(marker)}`,
  ].join("; ");
  // The transfer is one synchronous command whose completion is proved from
  // its separate output streams. Like executeSynchronousCommand, it must opt
  // into the provider's native collection before its one Start; otherwise a
  // provider whose receipts are presentation banners (Modal's SDK) can never
  // prove the exit, and every staging write reports an unknown outcome.
  const settled = await withNativeSynchronousCommandCollection(
    session as ChannelASession,
    async () => {
      // Resolve the Start method inside the scope: some providers install
      // their collection adapter (which wraps it) on first use.
      const exec = session.exec?.bind(session) ?? session.execCommand!.bind(session);
      const started = await exec({
        cmd: command,
        ...(input.runAs ? { runAs: input.runAs } : {}),
        yieldTimeMs: 250,
        maxOutputTokens: 1_000,
      });
      const sessionId = providerSessionIdFromResult(started);
      if (sessionId === null) {
        throw new Error("placement-private transfer did not yield an input session");
      }
      const first = await session.writeStdin!({
        sessionId,
        chars: payload,
        yieldTimeMs: PLACEMENT_PRIVATE_STDIN_WAIT_MS,
        maxOutputTokens: 1_000,
      });
      return await observeSynchronousCommand(
        synchronousCommandPage(session as ChannelASession, first, sessionId),
        async () =>
          synchronousCommandPage(
            session as ChannelASession,
            await session.writeStdin!({
              sessionId,
              chars: "",
              yieldTimeMs: 1_000,
              maxOutputTokens: 1_000,
            }),
            sessionId,
          ),
      );
    },
  );
  if (settled.exitCode !== 0 || !settled.stdout.includes(marker)) {
    throw new Error("placement-private transfer exited unsuccessfully");
  }
}
