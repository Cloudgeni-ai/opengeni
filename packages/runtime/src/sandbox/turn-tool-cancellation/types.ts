import type { SecretResolver } from "@opengeni/contracts";
import type { ChannelAExecArgs, ChannelASession } from "../channel-a/types";
import type { CredentialEnvironment } from "../credential-profile-delivery";
import type { RemoteOperationControl, RemoteOperationObservation } from "../op-correlation";
import type { PendingCommandSupervision } from "../provider-command-session";
import type { RoutingCommandDispatchOptions } from "../routing/routing-session/types";
import type { SecretFilesWriter } from "../secret-delivery";
import {
  SECRET_LEAK_SCAN_DEADLINE_SECONDS,
  SECRET_LEAK_SCAN_MAX_BYTES,
  type SecretLeakGuardRunner,
  type SecretLedgerKey,
  type SecretLedgerWriter,
} from "../secret-leak-guard";
import type { SynchronousCommandResult } from "../synchronous-command";

export type ToolCallDetails = {
  toolCall?: {
    callId?: string;
  };
};

export type FunctionToolInvoke = (
  runContext: unknown,
  input: string,
  details?: ToolCallDetails,
) => Promise<unknown>;

export type FunctionTool = Record<string, unknown> & {
  type: "function";
  name: string;
  invoke: FunctionToolInvoke;
};

export type ApplyPatchEditor = {
  createFile(operation: unknown, context?: unknown): Promise<unknown>;
  updateFile(operation: unknown, context?: unknown): Promise<unknown>;
  deleteFile(operation: unknown, context?: unknown): Promise<unknown>;
};

export type ApplyPatchTool = Record<string, unknown> & {
  type: "apply_patch";
  editor: ApplyPatchEditor;
};

export type ComputerTool = Record<string, unknown> & {
  type: "computer";
  computer: unknown;
};

export const delay = async (milliseconds: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, milliseconds));

export type ShellProcessIdentity = {
  pid: number;
  processGroupId: number;
};

export type ActiveShellSession = {
  sessionId: number;
  /** Original model command, before adding process-control shell wrappers. */
  command?: string;
  markerPath: string | null;
  token: string | null;
  interactive: boolean;
  runContext: Parameters<FunctionToolInvoke>[0];
  execInvoke: FunctionToolInvoke;
  writeInvoke: FunctionToolInvoke | null;
  processSession: CommandCancellationSession | null;
  // Capture before a terminal read removes the retained route; this describes
  // the adapter's error contract, never current process liveness.
  typedHandleLoss: boolean;
  identity: ShellProcessIdentity | null;
  identityValidated: boolean;
  cancellation: Promise<void> | null;
};

export type CommandCancellationSession = {
  execCommand?(
    args: TurnSandboxCommandArgs,
    options?: RoutingCommandDispatchOptions,
  ): Promise<string>;
  /** Resolve the physical cancellation primitive for the current route. A
   * routing proxy must answer from its resolved backend, not from the proxy's
   * always-present method surface or a pre-resolution PTY default. */
  commandCancellationTransport?(): Promise<"remote_operation" | "shell_session">;
  cancelExecCommand?(opId: string): Promise<boolean>;
  observeExecCommand?(opId: string): Promise<RemoteOperationObservation>;
  /** A mutable routing proxy waits for dispatch-time exact-provider binding. */
  requiresPinnedRemoteOperationControl?(): boolean;
  /** Abort a provider exec-start transport before it returns a session id. */
  cancelPendingExecCommand?(): Promise<void>;
  supportsPty?(): boolean;
  supportsCommandInput?(providerSessionId: number): boolean;
  hasRetainedProcess?(providerSessionId: number): boolean;
  reconcileRetainedProcess?(providerSessionId: number): Promise<boolean>;
  retainedProcessHasTypedHandleLoss?(providerSessionId: number): boolean;
  /** Whether the provider locator remains controllable from another worker
   * process after this turn returns. */
  canAdoptRetainedProcessAsBackgroundCommand?(providerSessionId: number): boolean;
  /** `processGroupMarker` is the wrapper's marker path, persisted with the
   * session background command so a later Pause, Cancel or explicit stop can
   * stop its whole process group without this turn's memory. */
  adoptRetainedProcessAsBackgroundCommand?(
    providerSessionId: number,
    command?: string,
    processGroupMarker?: string,
  ): Promise<void>;
  /** Rebind a session background command started by an earlier turn so this
   * turn reads and writes it through the retained-process path. False when the
   * handle is not such a command. */
  attachSessionProcess?(providerSessionId: number): Promise<boolean>;
  retainedProcessIdentity?(providerSessionId: number): { id: string } | null;
  cancelSupervisedCommand?(providerSessionId: number, reason: "explicit_stop"): Promise<boolean>;
  writeStdinForProcessRead?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  writeStdinForProcessMutation?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  writeStdinForProcessControl?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }): Promise<string>;
  execCommandForProcessControl?(
    providerSessionId: number,
    args: TurnSandboxCommandArgs,
  ): Promise<string>;
  /** Attempt-scoped private secret files (apply_patch / view_image `secretfile`). */
  writeSecretFiles?(
    scope: string,
    files: ReadonlyArray<{ path: string; content: Uint8Array }>,
  ): Promise<void>;
  /** Remove this attempt's secret files (attempt end; SEC-4). */
  clearSecretFilesForAttempt?(scope?: string): Promise<void>;
  /** The secret leak guard's read-only helper command. */
  execReadOnly?(args: {
    cmd: string;
    workdir?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }): Promise<{ stdout?: string; exitCode?: number | null }>;
  /** One private file of the secret leak guard's ledger. */
  writeSecretLedger?(file: { path: string; content: Uint8Array }): Promise<void>;
};

export function secretFilesWriter(session?: CommandCancellationSession): SecretFilesWriter | null {
  const write = session?.writeSecretFiles;
  return write ? async (scope, files) => await write.call(session, scope, files) : null;
}

/** The leak guard's helper runner on this session, or null when it has none. */
export function secretLeakGuardRunner(
  session?: CommandCancellationSession,
): SecretLeakGuardRunner | null {
  const execReadOnly = session?.execReadOnly;
  if (!execReadOnly) return null;
  return async ({ cmd, workdir }) => {
    const result = await execReadOnly.call(session, {
      cmd,
      ...(workdir ? { workdir } : {}),
      yieldTimeMs: (SECRET_LEAK_SCAN_DEADLINE_SECONDS + 5) * 1000,
      maxOutputTokens: SECRET_LEAK_SCAN_MAX_BYTES,
    });
    return { stdout: result.stdout ?? "", exitCode: result.exitCode ?? null };
  };
}

/** The leak guard's ledger writer on this session, or null when it has none. */
export function secretLedgerWriter(
  session?: CommandCancellationSession,
): SecretLedgerWriter | null {
  const write = session?.writeSecretLedger;
  return write ? async (file) => await write.call(session, file) : null;
}

export async function usesRemoteOperationCancellation(
  session: CommandCancellationSession | undefined,
): Promise<boolean> {
  const resolved = await session?.commandCancellationTransport?.();
  if (resolved !== undefined) {
    if (resolved !== "remote_operation" && resolved !== "shell_session") {
      throw new Error(`Unsupported sandbox command cancellation transport: ${String(resolved)}`);
    }
    return resolved === "remote_operation";
  }
  return Boolean(session?.cancelExecCommand) && session?.supportsPty?.() === false;
}

export type TurnSandboxCommandArgs = {
  cmd: string;
  workdir?: string;
  shell?: string;
  login?: boolean;
  tty?: boolean;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
  runAs?: string;
};

export type TurnSandboxCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  wallTimeSeconds: number;
};

export type TurnSandboxCommandSession = CommandCancellationSession & {
  exec?(args: TurnSandboxCommandArgs): Promise<unknown>;
  execCommand?(args: TurnSandboxCommandArgs): Promise<string>;
  writeStdin?(args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }): Promise<string>;
};

export type ActiveRemoteExec = {
  settled: boolean;
  ownershipTransferred: boolean;
  observation: RemoteOperationObservation | null;
  settledPromise: Promise<void>;
  /** Resolves when cancellation committed this operation to the durable
   * command ledger. Under handOffRemoteOperations that can happen while the
   * provider's foreground wait is still pending; the caller stops waiting. */
  custodyCommitted: Promise<void>;
  settle(): void;
  startOwnershipTransfer(opId: string): void;
  failOwnershipTransfer(opId: string): void;
  releaseCancellationAuthority(opId: string): void;
  settleNotDispatched(opId: string): void;
  /** The provider minted this exact operation id. */
  noteMinted(opId: string): void;
  /** The invocation ended without minting this entry's operation id, so no
   * operation of that identity exists to cancel, observe or hand off (for
   * example, a secret file write before the command failed). Releases it. */
  settleIfNeverMinted(): void;
  bindTransport(transport: RemoteOperationControl): void;
  /** End the operation's foreground wait now (a Steer is waiting); see yieldExecCommand. */
  requestYield(): void;
  observe(): Promise<RemoteOperationObservation | null>;
  cancel(): Promise<void>;
};

export type PendingShellStart = {
  supervision: PendingCommandSupervision;
  markerPath: string;
  cancellationPath: string;
  token: string;
  runContext: Parameters<FunctionToolInvoke>[0];
  execInvoke: FunctionToolInvoke;
  session: CommandCancellationSession | null;
  cancelProviderStart: (() => Promise<void>) | null;
  /** An exact retained route now owns physical cancellation of this start. */
  retainedHandoff: boolean;
  settled: boolean;
  settledPromise: Promise<void>;
  settle(retainedSessionId?: number): void;
  cancellation: Promise<void> | null;
};

/**
 * The worker may publish an attempt-quiesced receipt only after this fence
 * resolves. `cancel()` prevents new turn-owned sandbox calls, actively stops
 * shell processes, and `waitForQuiescence()` drains every capability call that
 * was already in flight. Cleanup/telemetry outside the sandbox capability set
 * remains independently attempt-fenced.
 */
export type TurnToolCancellationFence = {
  cancel(reason?: unknown): void;
  waitForQuiescence(): Promise<void>;
  /**
   * The attempt is ending because its worker is shutting down, so nothing in
   * this process will read the results of its remote (op-stream) operations.
   * From now on, cancellation hands each still-running operation to the
   * session's command ledger with a stop request as soon as that commits,
   * instead of waiting for the machine to prove its exit. A machine that is
   * slow or silent then cannot hold the attempt past the worker's force stop.
   * Pause, Steer and ordinary completion keep waiting for exact exit proof.
   */
  handOffRemoteOperations?(): void;
  /** Content-free snapshot for slow/finalization containment diagnostics. */
  outstandingWriters?(): Array<{
    kind: "tool_call" | "shell_session" | "pending_shell_start" | "remote_operation";
    count: number;
  }>;
  runSandboxCommand(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
  ): Promise<unknown>;
  runSandboxCommandStructured(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
  ): Promise<TurnSandboxCommandResult>;
  runSandboxCommandSynchronous(
    session: ChannelASession,
    args: ChannelAExecArgs,
  ): Promise<SynchronousCommandResult>;
  /**
   * Run work that a turn owns but that is no command, such as a file transfer
   * the machine runs itself. Cancelling the turn aborts `signal`; the work then
   * stops what it started and rejects, and the drain waits for that, except
   * under handOffRemoteOperations.
   */
  runCancellable?<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * While active, every model-facing foreground wait (the exec_command and
   * write_stdin wait windows) returns at its next provider slice with the
   * process's live handle, exactly as when its window ends: the process keeps
   * running and is adopted as a session background command. A handle that
   * cannot become one (turn-scoped, held in this worker's memory) first gets
   * up to TURN_SCOPED_STEER_GRACE_MS of its requested wait to finish, since
   * the handover stops it. The worker activates this while a Steer waits for
   * this turn, so the Steer is read within seconds instead of after the
   * requested wait.
   */
  setForegroundWaitYield(active: boolean): void;
  /**
   * Settle as not started every `exec_command` call of this attempt whose
   * operations were all still waiting for, or had failed in, routed-sandbox
   * resolution (for example while the sandbox was being created): nothing it
   * asked of the sandbox was sent. Returns their call ids. From then on their
   * operations are refused at resolution, so a sandbox that comes up later
   * never runs them. An attempt that ends calls this before it records the
   * outcome of its unfinished calls.
   */
  settleCommandCallsNotStarted?(): string[];
  /**
   * Remove every attempt-scoped secret file the wrapped sessions wrote
   * (`secretfile` paths, leftover env files). Called at attempt end after the
   * writers drain; rejects with the first failure after trying every session.
   */
  clearSecretFiles?(): Promise<void>;
};

export type TurnToolCancellationController = TurnToolCancellationFence & {
  wrapTools<T>(tools: T[], session?: CommandCancellationSession): T[];
};

export class TurnSandboxCommandCancelledError extends Error {
  readonly name = "TurnSandboxCommandCancelledError";

  constructor(reason: unknown) {
    super(
      reason instanceof Error
        ? reason.message
        : String(reason ?? "Turn sandbox tools were cancelled"),
      {
        ...(reason instanceof Error ? { cause: reason } : {}),
      },
    );
  }
}

export type TurnToolCancellationControllerOptions = {
  /** The sandbox manifest's TMPDIR, not the worker's temporary directory.
   * Resolve once so launch, reads and cancellation retain the same literal
   * marker identity even if the environment changes later. */
  sandboxTemporaryDirectory?: string;
  /**
   * The attempt's secret resolver. Commands, stdin, patches and image paths
   * holding `{{secret:…}}` / `{{secretfile:…}}` references are resolved below
   * every recorder (design §10.3). Omitted, or `enabled: false`, passes
   * references through literally.
   */
  secretResolver?: SecretResolver | null;
  /**
   * Key for the secret leak guard's ledger (docs/secrets.md, "Keeping values
   * out of commits"); derive it from a server secret with
   * `secretLedgerKeyFor` so every worker reads the same sandbox ledger.
   * Omitted, a key of this process is used.
   */
  secretLedgerKey?: SecretLedgerKey;
  /**
   * The attempt's credential profile: its variables are added to the
   * environment of every `exec_command` (including commands that keep
   * running in the background), below the command's own assignments.
   */
  credentials?: CredentialEnvironment | null;
  /**
   * The owner gave up on this attempt (an API-direct request that ran out of
   * provider-failure budget or time). Every retry and poll interval rejects
   * with this signal's reason from then on, so `waitForQuiescence()` and
   * running observation loops end instead of retrying forever. Abandonment
   * proves nothing about the processes: their registrations stay, and the
   * owner must leave them to durable reconciliation (for a direct request, by
   * releasing its lease holder). Omitted for turns, whose cancellation keeps
   * retrying until physical proof.
   */
  abandonSignal?: AbortSignal;
};
