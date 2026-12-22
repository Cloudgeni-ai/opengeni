import {
  runWithToolCallCorrelation,
  sanitizeOpIdToken,
  type RemoteOperationControl,
  type RemoteOperationObservation,
} from "./op-correlation";
import {
  hasTypedExecHandleLoss,
  isExecSessionLostBanner,
  parseExecBannerExitCode,
  parseExecBannerSessionId,
} from "./exec-banner";
import {
  RoutingMutationOutcomeUnknownError,
  RoutingWorkspaceRootChangedError,
  isRoutingMutationOutputRejectedError,
  renderRoutingMutationOutcomeUnknownToolResult,
  type RoutingCommandDispatchOptions,
} from "./routing/routing-session";
import { ActiveBackendUnresolvableError } from "./routing/backend-resolver";
import {
  newRoutedCallScope,
  runRoutedToolCall,
  settleRoutedCallNotStarted,
  type RoutedCallScope,
} from "./routing/routed-call-scope";
import {
  runApplyPatchWithSandboxTiming,
  runToolCallWithSandboxTiming,
} from "./routing/tool-call-sandbox-timing";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { sendCommandInput } from "./command-input";
import {
  withPendingCommandSupervision,
  ProviderCommandObservationUnavailableError,
  ProviderCommandInputOutcomeUnknownError,
  ProviderCommandStartRejectedError,
  isProviderCommandObservationUnavailableError,
  type PendingCommandSupervision,
} from "./provider-command-session";
import {
  ModalCommandStartNotDispatchedError,
  ModalCommandStartPreDispatchUnavailableError,
} from "./providers/modal-command-router-wire";
import {
  observeSynchronousCommand,
  synchronousCommandPage,
  SynchronousCommandOutcomeUnknownError,
  type SynchronousCommandResult,
} from "./synchronous-command";
import type { ChannelASession, ChannelAExecArgs } from "./channel-a";
import { withNativeSynchronousCommandCollection } from "./native-synchronous-collection";
import { isSecretReferenceError, type SecretResolver } from "@opengeni/contracts";
import {
  withCredentialProfileNotes,
  type CredentialEnvironment,
} from "./credential-profile-delivery";
import {
  bindSecretCarryToDispatch,
  prepareSecretExec,
  prepareSecretStdin,
  resolveSecretImagePath,
  resolveSecretPatchText,
  runWithSecretCarry,
  type SecretFilesWriter,
} from "./secret-delivery";
import {
  SECRET_LEAK_SCAN_DEADLINE_SECONDS,
  SECRET_LEAK_SCAN_MAX_BYTES,
  SecretLeakGuard,
  secretLedgerKeyFor,
  type SecretLedgerKey,
  type SecretLeakGuardRunner,
  type SecretLedgerWriter,
} from "./secret-leak-guard";

/**
 * The shell a wrapper re-executes for a new session. The Opengeni agent sets
 * `OPENGENI_SYSTEM_SHELL` to the dash or bash it falls back to while the
 * machine's `/bin/sh` cannot be started, so the command still runs there.
 */
const SYSTEM_SHELL_EXPANSION = '"${OPENGENI_SYSTEM_SHELL:-/bin/sh}"';
/** The macOS fallback for a missing setsid executable, with the same shell. */
const PYTHON_SESSION_EXEC =
  'import os,sys; os.setsid(); s=os.environ.get("OPENGENI_SYSTEM_SHELL") or "/bin/sh"; os.execv(s, [s, "-c", sys.argv[1]])';
const TURN_PROVIDER_YIELD_SLICE_MS = 250;
const TURN_DEFAULT_MODEL_WAIT_MS = 10_000;
/**
 * The ordinary window: a wait longer than this returns once output produced
 * during the call has gone quiet (CUT_POLLING_OUTPUT_QUIET_MS).
 */
const TURN_ORDINARY_MODEL_WAIT_MS = 30_000;
/**
 * Cut polling: honor the model's requested foreground wait up to this ceiling
 * instead of a 30-second cap.
 * Models request 60-300 s for builds and test suites; the silent 30-second cap
 * turned each such command into repeated empty `write_stdin` polls, each a
 * full-context model request. The wait still returns on exit and stays
 * cancellable between provider slices. The ceiling stays under the default
 * 5-minute Claude prompt-cache TTL (and typical OpenAI in-memory retention) so
 * the next request still reads the cached prefix instead of rewriting it.
 */
const CUT_POLLING_MAX_MODEL_WAIT_MS = 240_000;
/**
 * Finish floor: an `exec_command` without a TTY that the
 * model did not explicitly background waits at least this long for its exit,
 * however short a wait it asked for, and still returns the moment it exits.
 * Models often ask for a wait of a second or less and then poll the
 * background handle with `command_read`, each poll a full-context model
 * request, although most such commands (tests, builds, lint) finish within a
 * minute. Servers, watchers and deliberate parallel runs pass
 * `background: true` (or use a TTY) to get the requested short wait. A
 * floored command that printed and then went quiet returns only once the floor
 * has passed (CUT_POLLING_OUTPUT_QUIET_MS): test runners commonly print a
 * header and then stay silent for tens of seconds. Output that ends in an input
 * prompt still returns after a short silence, and a waiting Steer, Pause or
 * turn cancellation ends the wait at the next slice as before.
 */
export const COMMAND_FINISH_FLOOR_MS = 60_000;
/**
 * A long wait must not hold a dev server, watcher, tail or
 * REPL for minutes after it printed what the model needs. Once the ordinary
 * (30-second) window has passed, a command that produced output during this
 * call and then stayed quiet this long returns control. The 30-second floor
 * keeps the result identical to the default for every command the default
 * already returned inline: in DeepSWE runs, output-then-silence gaps of 5-30 s
 * are common in builds and tests, and a shorter floor would add model polls.
 */
const CUT_POLLING_OUTPUT_QUIET_MS = 5_000;
/** Output that ends in an input prompt returns after this much silence. */
const CUT_POLLING_PROMPT_QUIET_MS = 2_000;
/**
 * A Steer returns a foreground wait at once when the process keeps running as
 * a session background command. A turn-scoped process (a handle held in one
 * worker's memory) stops at the Steer's handover, as at any turn end, so its
 * wait gets this much longer to see a short command finish and keep its
 * result; after that the Steer is read and the process stops at the handover.
 */
export const TURN_SCOPED_STEER_GRACE_MS = 5_000;
const SHELL_HELPER_YIELD_MS = 1_000;
const SHELL_GRACEFUL_POLLS = 2;
const SHELL_POLL_MS = 100;
const SHELL_MARKER_DIR = "/tmp/opengeni-turn-shell";
const RETAINED_SHELL_MARKER_PENDING_EXIT_CODE = 74;
const RETAINED_SHELL_GROUP_LIVE_EXIT_CODE = 75;
const RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE = 76;

type ToolCallDetails = {
  toolCall?: {
    callId?: string;
  };
};

type FunctionToolInvoke = (
  runContext: unknown,
  input: string,
  details?: ToolCallDetails,
) => Promise<unknown>;

type FunctionTool = Record<string, unknown> & {
  type: "function";
  name: string;
  invoke: FunctionToolInvoke;
};

type ApplyPatchEditor = {
  createFile(operation: unknown, context?: unknown): Promise<unknown>;
  updateFile(operation: unknown, context?: unknown): Promise<unknown>;
  deleteFile(operation: unknown, context?: unknown): Promise<unknown>;
};

type ApplyPatchTool = Record<string, unknown> & {
  type: "apply_patch";
  editor: ApplyPatchEditor;
};

type ComputerTool = Record<string, unknown> & {
  type: "computer";
  computer: unknown;
};

const delay = async (milliseconds: number): Promise<void> =>
  await new Promise((resolve) => setTimeout(resolve, milliseconds));

type ShellProcessIdentity = {
  pid: number;
  processGroupId: number;
};

type ActiveShellSession = {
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

type CommandCancellationSession = {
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

function secretFilesWriter(session?: CommandCancellationSession): SecretFilesWriter | null {
  const write = session?.writeSecretFiles;
  return write ? async (scope, files) => await write.call(session, scope, files) : null;
}

/** The leak guard's helper runner on this session, or null when it has none. */
function secretLeakGuardRunner(session?: CommandCancellationSession): SecretLeakGuardRunner | null {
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
function secretLedgerWriter(session?: CommandCancellationSession): SecretLedgerWriter | null {
  const write = session?.writeSecretLedger;
  return write ? async (file) => await write.call(session, file) : null;
}

async function usesRemoteOperationCancellation(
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

type ActiveRemoteExec = {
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

type PendingShellStart = {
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

function cancellationError(reason: unknown): Error {
  return new TurnSandboxCommandCancelledError(reason);
}

function parsedObject(input: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(input) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cappedYield(value: unknown, cap: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? Math.min(value, cap)
    : cap;
}

function boundedModelWaitMs(value: unknown, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? Math.min(value, max)
    : TURN_DEFAULT_MODEL_WAIT_MS;
}

/** The model's requested foreground wait, capped at CUT_POLLING_MAX_MODEL_WAIT_MS. */
export function modelWaitMs(value: unknown): number {
  return boundedModelWaitMs(value, CUT_POLLING_MAX_MODEL_WAIT_MS);
}

/** The requested wait within the ordinary window. */
function ordinaryWaitMs(value: unknown): number {
  return boundedModelWaitMs(value, TURN_ORDINARY_MODEL_WAIT_MS);
}

// oxlint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
const INPUT_PROMPT_TAIL = /(?:[?:>$#]|\[[yn]\/[yn]\]|\((?:y|yes)\/(?:n|no)\))[ \t]?$/i;

/**
 * True when the visible last line of command output looks like a prompt that
 * is waiting for input (a REPL `>>> `/`> `, a shell `$ `, `Password: `,
 * `Continue? [y/N] `): non-empty, not newline-terminated, short, and ending in a
 * prompt marker. Progress output (`.....`, `[ 45%]`) does not match.
 */
export function looksLikeInputPrompt(output: string): boolean {
  if (output.length === 0 || output.endsWith("\n")) return false;
  const lastLine = output.slice(output.lastIndexOf("\n") + 1);
  const visible = lastLine.slice(lastLine.lastIndexOf("\r") + 1).replace(ANSI_ESCAPE, "");
  return visible.trim().length > 0 && visible.length <= 200 && INPUT_PROMPT_TAIL.test(visible);
}

/** Model-facing foreground wait for one exec/read call. */
function foregroundWait(
  value: unknown,
  options: { finishFloor?: boolean } = {},
): { waitMs: number; quietReturnAfterMs: number } {
  if (options.finishFloor === true) {
    const requested = modelWaitMs(value);
    const waitMs = Math.max(requested, COMMAND_FINISH_FLOOR_MS);
    // A wait the model itself asked to make longer than the ordinary window
    // keeps its ordinary quiet return; only a raised short wait delays it to
    // the floor.
    return requested > TURN_ORDINARY_MODEL_WAIT_MS
      ? { waitMs, quietReturnAfterMs: ordinaryWaitMs(value) }
      : { waitMs, quietReturnAfterMs: COMMAND_FINISH_FLOOR_MS };
  }
  return { waitMs: modelWaitMs(value), quietReturnAfterMs: ordinaryWaitMs(value) };
}

/**
 * The model-facing wait of one `exec_command` call. A command without a TTY
 * that is not explicitly backgrounded waits at least COMMAND_FINISH_FLOOR_MS;
 * `tty: true` and `background: true` keep the requested wait.
 */
export function execCommandForegroundWait(args: {
  yield_time_ms?: unknown;
  tty?: unknown;
  background?: unknown;
}): { waitMs: number; quietReturnAfterMs: number } {
  return foregroundWait(args.yield_time_ms, {
    finishFloor: args.tty === false && args.background !== true,
  });
}

function execOutput(raw: string): string {
  const marker = "\nOutput:\n";
  const index = raw.indexOf(marker);
  return index >= 0 ? raw.slice(index + marker.length) : "";
}

function nativeCommandBanner(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") {
    throw new Error("Sandbox command returned an invalid result");
  }
  const value = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    exitCode?: unknown;
    exit_code?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
  };
  const sessionId =
    typeof value.sessionId === "number"
      ? value.sessionId
      : typeof value.session_id === "number"
        ? value.session_id
        : null;
  const exitCode =
    typeof value.exitCode === "number"
      ? value.exitCode
      : typeof value.exit_code === "number"
        ? value.exit_code
        : null;
  const output = [value.output, value.stderr, value.stdout]
    .filter(
      (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
    )
    .join("\n");
  if (sessionId !== null) {
    return `Process running with session ID ${sessionId}\n\nOutput:\n${output}`;
  }
  if (exitCode !== null) {
    return `Process exited with code ${exitCode}\n\nOutput:\n${output}`;
  }
  throw new Error("Sandbox command did not report a session id or exit code");
}

type NativeCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  sessionId: number | null;
  wallTimeSeconds: number;
};

function nativeCommandResult(result: unknown): NativeCommandResult {
  if (typeof result === "string") {
    return {
      stdout: execOutput(result),
      stderr: "",
      exitCode: parseExecBannerExitCode(result),
      sessionId: parseExecBannerSessionId(result),
      wallTimeSeconds: 0,
    };
  }
  if (!result || typeof result !== "object") {
    throw new Error("Sandbox command returned an invalid result");
  }
  const value = result as {
    output?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    exitCode?: unknown;
    exit_code?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
    wallTimeSeconds?: unknown;
  };
  return {
    stdout:
      typeof value.stdout === "string"
        ? value.stdout
        : typeof value.output === "string"
          ? value.output
          : "",
    stderr: typeof value.stderr === "string" ? value.stderr : "",
    exitCode:
      typeof value.exitCode === "number"
        ? value.exitCode
        : typeof value.exit_code === "number"
          ? value.exit_code
          : null,
    sessionId:
      typeof value.sessionId === "number"
        ? value.sessionId
        : typeof value.session_id === "number"
          ? value.session_id
          : null,
    wallTimeSeconds:
      typeof value.wallTimeSeconds === "number" && value.wallTimeSeconds >= 0
        ? value.wallTimeSeconds
        : 0,
  };
}

function completedCommandBanner(exitCode: number, output: string): string {
  return `Process exited with code ${exitCode}\n\nOutput:\n${output}`;
}

function runningCommandBanner(sessionId: number, output: string, commandId?: string): string {
  return `Process running with session ID ${sessionId}${commandId ? `\nCommand ID: ${commandId}` : ""}\n\nOutput:\n${output}`;
}

function appendBoundedOutput(current: string, chunk: string, maxOutputTokens: number): string {
  const maxChars = Math.max(512, maxOutputTokens * 4);
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
}

function singleQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function shellMarkerPath(token: string, directory = SHELL_MARKER_DIR): string {
  if (!posix.isAbsolute(directory) || directory.includes("\0")) {
    throw new Error("Sandbox temporary directory must be absolute");
  }
  return `${directory}/${token}`;
}

function shellCancellationPath(markerPath: string): string {
  return `${markerPath}.cancelled`;
}

/** The marker an adopted command keeps for a later process-group stop. A
 * wrapper marker that fails validation is dropped (the command can then only
 * be observed, not signalled, once adopted), and the drop is logged. */
function adoptableProcessGroupMarker(markerPath: string | null | undefined): string | undefined {
  if (!markerPath) return undefined;
  const valid = isTurnShellMarkerPath(markerPath);
  if (valid) return markerPath;
  console.warn("turn shell process-group marker dropped at background adoption", {
    reason: "unrecognized_marker_path",
    length: String(markerPath).length,
  });
  return undefined;
}

const TURN_SHELL_MARKER_PATH =
  /^\/[A-Za-z0-9._/-]{0,512}\/opengeni-turn-shell\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Whether `value` is the process-group marker path a turn shell wrapper
 * writes: an absolute `<tmp>/opengeni-turn-shell/<uuid>` path, never a
 * relative, traversing or otherwise unexpected one. */
export function isTurnShellMarkerPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TURN_SHELL_MARKER_PATH.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  );
}

function processInspectionCommandLines(): string[] {
  return [
    "__opengeni_process_group_id() {",
    '  __opengeni_lookup_pid="$1"',
    '  __opengeni_lookup_pgid=""',
    "  if command -v ps >/dev/null 2>&1; then",
    '    __opengeni_lookup_pgid="$(command ps -o pgid= -p "$__opengeni_lookup_pid" 2>/dev/null | command tr -d \'[:space:]\')"',
    "  fi",
    '  case "$__opengeni_lookup_pgid" in',
    '    ""|*[!0-9]*) ;;',
    "    *) command printf '%s\\n' \"$__opengeni_lookup_pgid\"; return 0 ;;",
    "  esac",
    '  [ -r "/proc/$__opengeni_lookup_pid/stat" ] || return 1',
    '  IFS= read -r __opengeni_lookup_stat < "/proc/$__opengeni_lookup_pid/stat" || return 1',
    '  __opengeni_lookup_tail="${__opengeni_lookup_stat##*) }"',
    '  [ "$__opengeni_lookup_tail" != "$__opengeni_lookup_stat" ] || return 1',
    "  set -- $__opengeni_lookup_tail",
    '  [ "$#" -ge 3 ] || return 1',
    '  case "$3" in ""|*[!0-9]*) return 1 ;; esac',
    "  command printf '%s\\n' \"$3\"",
    "}",
    "__opengeni_process_args() {",
    '  __opengeni_lookup_pid="$1"',
    '  __opengeni_lookup_args=""',
    "  if command -v ps >/dev/null 2>&1; then",
    '    __opengeni_lookup_args="$(command ps -ww -o args= -p "$__opengeni_lookup_pid" 2>/dev/null)"',
    "  fi",
    '  if [ -n "$__opengeni_lookup_args" ]; then',
    "    command printf '%s\\n' \"$__opengeni_lookup_args\"",
    "    return 0",
    "  fi",
    '  [ -r "/proc/$__opengeni_lookup_pid/cmdline" ] || return 1',
    "  command tr '\\000' ' ' < \"/proc/$__opengeni_lookup_pid/cmdline\"",
    "}",
  ];
}

function cancellableGroupLeaderCommand(command: string, markerPath: string): string {
  const marker = singleQuote(markerPath);
  const markerDir = singleQuote(posix.dirname(markerPath));
  return [
    ...processInspectionCommandLines(),
    `__opengeni_marker=${marker}`,
    "umask 077",
    `command mkdir -p ${markerDir} || exit 125`,
    '__opengeni_pid="$$"',
    '__opengeni_pgid="$(__opengeni_process_group_id "$__opengeni_pid")"',
    'case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    '[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit 125',
    // Never signal a provider/container-wide process group. A cancellable PTY
    // command must be its group's leader; fail the command closed otherwise.
    '[ "$__opengeni_pid" = "$__opengeni_pgid" ] || exit 125',
    'command printf \'%s %s\\n\' "$__opengeni_pid" "$__opengeni_pgid" > "$__opengeni_marker" || exit 125',
    "trap 'command rm -f \"$__opengeni_marker\"' EXIT",
    "(",
    command,
    ")",
    "__opengeni_status=$?",
    'exit "$__opengeni_status"',
  ].join("\n");
}

export function cancellableShellCommand(command: string, markerPath: string): string {
  const cancellationPath = shellCancellationPath(markerPath);
  const groupLeaderCommand = cancellableGroupLeaderCommand(
    [
      // Publish identity before checking the exact per-invocation tombstone.
      // Cancellation before provider yield therefore either blocks user code
      // here or observes this marker and terminates this same process group.
      `[ ! -e ${singleQuote(cancellationPath)} ] || exit 130`,
      command,
    ].join("\n"),
    markerPath,
  );
  // Carry the group-leader program once, verbatim. The setsid, python and
  // in-place branches all run this same text, so embedding it per branch
  // tripled every command's provider argv and forced callers to split payloads
  // into more sandbox round trips. A quoted heredoc keeps the exact command
  // bytes visible (secret delivery matches its command by that text); the
  // in-place branch evaluates the identical text in the current shell.
  const capture = heredocSourceCapture(groupLeaderCommand, markerPath);
  return [
    ...processInspectionCommandLines(),
    ...capture.lines,
    '__opengeni_outer_pid="$$"',
    '__opengeni_outer_pgid="$(__opengeni_process_group_id "$__opengeni_outer_pid")"',
    'case "$__opengeni_outer_pid:$__opengeni_outer_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    'if [ "$__opengeni_outer_pid" != "$__opengeni_outer_pgid" ]; then',
    '  __opengeni_setsid="$(command -v setsid 2>/dev/null)"',
    '  if [ -n "$__opengeni_setsid" ]; then',
    `    exec "$__opengeni_setsid" ${SYSTEM_SHELL_EXPANSION} -c "$${capture.variable}"`,
    "  fi",
    // macOS has setsid(2), but no setsid executable. The parent is proven
    // not to be a group leader, so the same process can safely start a session.
    '  __opengeni_python="$(command -v python3 2>/dev/null)"',
    '  [ -n "$__opengeni_python" ] || exit 125',
    `  exec "$__opengeni_python" -c ${singleQuote(PYTHON_SESSION_EXEC)} "$${capture.variable}"`,
    "fi",
    `eval "$${capture.variable}"`,
  ].join("\n");
}

/** Read `source` byte-for-byte from a quoted heredoc into a shell variable,
 * without external tools. The program starts by unsetting that variable, so
 * code evaluated in the current shell never observes it. The delimiter is
 * derived from the per-invocation marker, keeping the wrapper a pure function
 * of its inputs, and is re-derived until it cannot collide with the source. */
function heredocSourceCapture(source: string, seed: string): { lines: string[]; variable: string } {
  const derive = (attempt: number) =>
    createHash("sha256").update(`${seed}\0${attempt}`, "utf8").digest("hex").slice(0, 32);
  let attempt = 0;
  let token = derive(attempt);
  let delimiter = `__OPENGENI_HEREDOC_${token}__`;
  let sentinel = `__OPENGENI_END_${token}__`;
  while (source.split("\n").includes(delimiter) || source.includes(sentinel)) {
    attempt += 1;
    token = derive(attempt);
    delimiter = `__OPENGENI_HEREDOC_${token}__`;
    sentinel = `__OPENGENI_END_${token}__`;
  }
  const variable = `__opengeni_program_${token}`;
  const line = `${variable}_line`;
  const found = `${variable}_found`;
  return {
    variable,
    lines: [
      `${variable}=""`,
      `${line}=""`,
      `${found}=0`,
      `while IFS= read -r ${line}; do`,
      `  case "$${line}" in`,
      `    *${sentinel})`,
      `      ${line}="\${${line}%${sentinel}}"`,
      `      ${variable}="$${variable}$${line}"`,
      `      ${found}=1`,
      "      break ;;",
      "    *)",
      `      ${variable}="$${variable}$${line}
"`,
      "      ;;",
      "  esac",
      `done <<'${delimiter}'`,
      `unset ${variable}\n${source}${sentinel}`,
      delimiter,
      `[ "$${found}" = 1 ] || exit 125`,
      `unset ${line} ${found}`,
    ],
  };
}

/** Keep large internal synchronous commands out of the repeated process-group
 * launch branches. A quoted heredoc transports the source once, then the
 * source is passed in the environment and removed before user code runs; the
 * retained provider process still owns the same marker, process group, and
 * terminal exit status as the ordinary shell wrapper. */
export function cancellableSynchronousShellCommand(command: string, markerPath: string): string {
  const cancellationPath = shellCancellationPath(markerPath);
  const source = [`[ ! -e ${singleQuote(cancellationPath)} ] || exit 130`, command].join("\n");
  let token = crypto.randomUUID().replaceAll("-", "_");
  let delimiter = `__OPENGENI_SYNC_HEREDOC_${token}__`;
  let sentinel = `__OPENGENI_SYNC_END_${token}__`;
  while (source.split("\n").includes(delimiter) || source.includes(sentinel)) {
    token = crypto.randomUUID().replaceAll("-", "_");
    delimiter = `__OPENGENI_SYNC_HEREDOC_${token}__`;
    sentinel = `__OPENGENI_SYNC_END_${token}__`;
  }
  const sourceVariable = `__opengeni_sync_source_${token}`;
  const bodyVariable = `__opengeni_sync_body_${token}`;
  const marker = singleQuote(markerPath);
  const markerDir = singleQuote(posix.dirname(markerPath));
  const groupLeaderCommand = [
    ...processInspectionCommandLines(),
    `[ "\${${sourceVariable}+x}" = x ] || exit 125`,
    `${bodyVariable}="$${sourceVariable}"`,
    `unset ${sourceVariable}`,
    `__opengeni_marker=${marker}`,
    "umask 077",
    `command mkdir -p ${markerDir} || exit 125`,
    '__opengeni_pid="$$"',
    '__opengeni_pgid="$(__opengeni_process_group_id "$__opengeni_pid")"',
    'case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    '[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit 125',
    '[ "$__opengeni_pid" = "$__opengeni_pgid" ] || exit 125',
    'command printf \'%s %s\\n\' "$__opengeni_pid" "$__opengeni_pgid" > "$__opengeni_marker" || exit 125',
    "trap 'command rm -f \"$__opengeni_marker\"' EXIT",
    "(",
    `eval "$${bodyVariable}"`,
    ")",
    "__opengeni_status=$?",
    `unset ${bodyVariable}`,
    'exit "$__opengeni_status"',
  ].join("\n");

  return [
    ...processInspectionCommandLines(),
    '__opengeni_outer_pid="$$"',
    '__opengeni_outer_pgid="$(__opengeni_process_group_id "$__opengeni_outer_pid")"',
    'case "$__opengeni_outer_pid:$__opengeni_outer_pgid" in *[!0-9:]*|*:|:*) exit 125 ;; esac',
    `${sourceVariable}=""`,
    `${bodyVariable}_line=""`,
    `${bodyVariable}_found=0`,
    `while IFS= read -r ${bodyVariable}_line; do`,
    `  case "$${bodyVariable}_line" in`,
    `    *${sentinel})`,
    `      ${bodyVariable}_line="\${${bodyVariable}_line%${sentinel}}"`,
    `      ${sourceVariable}="$${sourceVariable}$${bodyVariable}_line"`,
    `      ${bodyVariable}_found=1`,
    "      break ;;",
    "    *)",
    `      ${sourceVariable}="$${sourceVariable}$${bodyVariable}_line
"`,
    "      ;;",
    "  esac",
    `done <<'${delimiter}'`,
    `${source}${sentinel}`,
    delimiter,
    ` [ "$${bodyVariable}_found" = 1 ] || exit 125`,
    `export ${sourceVariable}`,
    'if [ "$__opengeni_outer_pid" != "$__opengeni_outer_pgid" ]; then',
    '  __opengeni_setsid="$(command -v setsid 2>/dev/null)"',
    '  if [ -n "$__opengeni_setsid" ]; then',
    `    exec "$__opengeni_setsid" ${SYSTEM_SHELL_EXPANSION} -c ${singleQuote(groupLeaderCommand)}`,
    "  fi",
    '  __opengeni_python="$(command -v python3 2>/dev/null)"',
    '  [ -n "$__opengeni_python" ] || exit 125',
    `  exec "$__opengeni_python" -c ${singleQuote(PYTHON_SESSION_EXEC)} ${singleQuote(groupLeaderCommand)}`,
    "fi",
    groupLeaderCommand,
  ].join("\n");
}

function pendingShellCancellationCommand(state: PendingShellStart): string {
  const marker = singleQuote(state.markerPath);
  const cancellation = singleQuote(state.cancellationPath);
  const markerDir = singleQuote(posix.dirname(state.markerPath));
  const token = singleQuote(state.token);
  return [
    ...processInspectionCommandLines(),
    "umask 077",
    `command mkdir -p ${markerDir} || exit 76`,
    // `:` is a shell special builtin, not an external command. `command :`
    // happens to work in bash but fails in zsh (the ordinary macOS Local
    // provider default) after the redirection has already created the file.
    // That left the user command fenced while the cancellation proof retried
    // exit 76 forever. Invoke the portable special builtin directly.
    `: > ${cancellation} || exit 76`,
    `__opengeni_marker=${marker}`,
    `__opengeni_token=${token}`,
    '[ -r "$__opengeni_marker" ] || exit 0',
    'IFS=" " read -r __opengeni_pid __opengeni_pgid < "$__opengeni_marker" || exit 76',
    'case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit 76 ;; esac',
    '[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit 76',
    '__opengeni_args="$(__opengeni_process_args "$__opengeni_pid")" || { command rm -f "$__opengeni_marker"; exit 0; }',
    'case "$__opengeni_args" in *"$__opengeni_token"*) ;; *) command rm -f "$__opengeni_marker"; exit 0 ;; esac',
    '__opengeni_live_pgid="$(__opengeni_process_group_id "$__opengeni_pid")" || { command rm -f "$__opengeni_marker"; exit 0; }',
    '[ "$__opengeni_live_pgid" = "$__opengeni_pgid" ] || { command rm -f "$__opengeni_marker"; exit 0; }',
    'command kill -TERM "-$__opengeni_pgid" 2>/dev/null || true',
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null || { command rm -f "$__opengeni_marker"; exit 0; }',
    'command kill -KILL "-$__opengeni_pgid" 2>/dev/null || true',
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit 76',
    'command rm -f "$__opengeni_marker"',
    "exit 0",
  ].join("\n");
}

/**
 * Cancel a yielded, durably retained POSIX command in one provider control
 * operation. The older path performed a separate provider round trip for the
 * marker read, identity check, TERM, each grace poll, KILL, and each absence
 * poll. Modal commonly spends close to a second on each control operation, so
 * that correct-but-chatty sequence could miss the workflow's physical-
 * cancellation budget even though the in-box work itself takes milliseconds.
 *
 * This helper keeps the same authority boundary inside the sandbox: publish the
 * invocation tombstone, read the exact randomized marker, validate PID = PGID,
 * require the token in that PID's command line, re-read the live PGID, then
 * signal only that isolated group. It gives TERM a short in-box grace period,
 * escalates to KILL, and returns success only after group absence. If the group
 * remains live, the entire token/identity guard is re-run before retrying;
 * malformed, mismatched, or unavailable identity never opens the fence.
 */
function retainedShellCancellationCommand(state: ActiveShellSession): string {
  return processGroupStopScript(state.markerPath!, state.token!, {
    termPolls: 4,
    pollSeconds: "0.025",
    tombstone: true,
  });
}

/** Exit codes of {@link processGroupStopCommand}. */
export const PROCESS_GROUP_STOP_EXIT = {
  /** The group is absent (stopped now or already gone). */
  stopped: 0,
  /** No marker: the wrapper never started user code or already exited. */
  markerAbsent: RETAINED_SHELL_MARKER_PENDING_EXIT_CODE,
  /** The group survived TERM and KILL. */
  groupLive: RETAINED_SHELL_GROUP_LIVE_EXIT_CODE,
  /** Identity could not be read or validated. */
  inconclusive: RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE,
} as const;

/**
 * The in-box helper that stops the process group of a command started through
 * {@link cancellableShellCommand}, given only its marker path. A session
 * background command outlives the turn that wrapped it, so whoever stops it
 * later (Pause, terminal Cancel or an explicit stop, through the
 * retained-process reconciler) knows the persisted marker path but not the
 * turn's in-memory state. The token is the marker's file name, exactly as the
 * wrapper derived it. The same token/PGID identity guard as the in-turn
 * cancellation runs before any signal, TERM escalates to KILL after
 * `termGraceMs` (the reconciler runs outside the in-turn control budget, so it
 * can afford the same grace as a supervised stop), and success means the
 * group is absent. No start tombstone is written: an adopted command's user
 * code is already running, so repeated sweeps leave nothing behind. The result
 * is a best-effort stop only: exit/loss proof still comes from the provider.
 */
export function processGroupStopCommand(
  markerPath: string,
  options: { termGraceMs: number },
): string {
  if (!isTurnShellMarkerPath(markerPath)) {
    throw new Error("Process-group stop requires a turn shell marker path");
  }
  const termPolls = Math.max(1, Math.min(600, Math.ceil(options.termGraceMs / 100)));
  return processGroupStopScript(markerPath, posix.basename(markerPath), {
    termPolls,
    pollSeconds: "0.1",
    tombstone: false,
  });
}

function processGroupStopScript(
  markerPath: string,
  rawToken: string,
  grace: { termPolls: number; pollSeconds: "0.025" | "0.1"; tombstone: boolean },
): string {
  const marker = singleQuote(markerPath);
  const cancellation = singleQuote(shellCancellationPath(markerPath));
  const markerDir = singleQuote(posix.dirname(markerPath));
  const token = singleQuote(rawToken);
  const termPolls = Math.trunc(grace.termPolls);
  return [
    ...processInspectionCommandLines(),
    "umask 077",
    // The tombstone blocks user code that has not started yet; only the
    // in-turn cancellation can race a start.
    ...(grace.tombstone
      ? [
          `command mkdir -p ${markerDir} || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
          `: > ${cancellation} || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
        ]
      : []),
    `__opengeni_marker=${marker}`,
    `__opengeni_token=${token}`,
    `[ -r "$__opengeni_marker" ] || exit ${RETAINED_SHELL_MARKER_PENDING_EXIT_CODE}`,
    `IFS=" " read -r __opengeni_pid __opengeni_pgid < "$__opengeni_marker" || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
    `case "$__opengeni_pid:$__opengeni_pgid" in *[!0-9:]*|*:|:*) exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE} ;; esac`,
    `[ "$__opengeni_pid" -gt 1 ] && [ "$__opengeni_pgid" -gt 1 ] || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
    // The wrapper admits user code only after proving it is the isolated group
    // leader. Requiring the same fact here prevents a corrupt marker from ever
    // naming a container/provider-wide process group.
    `[ "$__opengeni_pid" = "$__opengeni_pgid" ] || exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}`,
    `__opengeni_args="$(__opengeni_process_args "$__opengeni_pid")" || { command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0; }`,
    `case "$__opengeni_args" in *"$__opengeni_token"*) ;; *) command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0 ;; esac`,
    `__opengeni_live_pgid="$(__opengeni_process_group_id "$__opengeni_pid")" || { command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0; }`,
    `[ "$__opengeni_live_pgid" = "$__opengeni_pgid" ] || { command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit ${RETAINED_SHELL_PROOF_INCONCLUSIVE_EXIT_CODE}; command rm -f "$__opengeni_marker"; exit 0; }`,
    'command kill -TERM "-$__opengeni_pgid" 2>/dev/null || true',
    "__opengeni_poll=0",
    `while command kill -0 "-$__opengeni_pgid" 2>/dev/null && [ "$__opengeni_poll" -lt ${termPolls} ]; do`,
    `  command sleep ${grace.pollSeconds} 2>/dev/null || true`,
    "  __opengeni_poll=$((__opengeni_poll + 1))",
    "done",
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null || { command rm -f "$__opengeni_marker"; exit 0; }',
    "__opengeni_poll=0",
    'while command kill -0 "-$__opengeni_pgid" 2>/dev/null && [ "$__opengeni_poll" -lt 12 ]; do',
    '  command kill -KILL "-$__opengeni_pgid" 2>/dev/null || true',
    "  command sleep 0.025 2>/dev/null || true",
    "  __opengeni_poll=$((__opengeni_poll + 1))",
    "done",
    'command kill -0 "-$__opengeni_pgid" 2>/dev/null || { command rm -f "$__opengeni_marker"; exit 0; }',
    `exit ${RETAINED_SHELL_GROUP_LIVE_EXIT_CODE}`,
  ].join("\n");
}

function shellHelperInput(command: string): string {
  const args = shellHelperArgs(command);
  return JSON.stringify({
    cmd: args.cmd,
    login: args.login,
    tty: args.tty,
    yield_time_ms: args.yieldTimeMs,
    max_output_tokens: args.maxOutputTokens,
  });
}

function shellHelperArgs(command: string): TurnSandboxCommandArgs {
  return {
    cmd: command,
    login: false,
    tty: false,
    yieldTimeMs: SHELL_HELPER_YIELD_MS,
    maxOutputTokens: 128,
  };
}

function retainedProcessSession(
  session: CommandCancellationSession | undefined,
  providerSessionId: number,
): CommandCancellationSession | null {
  return session?.hasRetainedProcess?.(providerSessionId) === true ? session : null;
}

/**
 * The model-facing rendering for a fault raised on a direct (non-SDK-tool)
 * retained-process path. A durable terminal-process fence is not a retryable
 * tool failure: replay its already-known exit/loss result without another
 * provider call. Every other fault mirrors the Agents SDK's default tool
 * `errorFunction` byte-for-byte so `write_stdin` to a retained PTY reports a
 * fenced/failed admission exactly like `exec_command` on the same lease: as the
 * tool's string result, keeping the run alive instead of failing the turn.
 */
export function renderDirectToolFault(error: unknown, retainedProcessSessionId?: number): string {
  if (isRoutingMutationOutputRejectedError(error)) throw error;
  if (error instanceof SynchronousCommandOutcomeUnknownError) return error.message;
  if (error instanceof ProviderCommandInputOutcomeUnknownError) {
    return `Command input acknowledgement unavailable${retainedProcessSessionId === undefined ? "" : ` for session ID ${retainedProcessSessionId}`}. The input may have been accepted; its outcome is unknown and it was not resent. Do not resend stdin. Inspect the existing command with write_stdin using empty chars.`;
  }
  if (isProviderCommandObservationUnavailableError(error)) {
    return `Command observation unavailable${retainedProcessSessionId === undefined ? "" : ` for session ID ${retainedProcessSessionId}`}. Outcome unknown; the original invocation remains retained. Do not replay the command or resend stdin; observe the existing command.`;
  }
  try {
    const terminal = error as {
      name?: unknown;
      code?: unknown;
      state?: unknown;
      exitCode?: unknown;
    };
    if (
      retainedProcessSessionId !== undefined &&
      Number.isSafeInteger(retainedProcessSessionId) &&
      terminal.name === "SandboxRetainedProcessTerminalError" &&
      terminal.code === "process_fenced"
    ) {
      if (
        terminal.state === "exited" &&
        typeof terminal.exitCode === "number" &&
        Number.isSafeInteger(terminal.exitCode)
      ) {
        return `Process exited with code ${terminal.exitCode}\n\nOutput:\n`;
      }
      if (terminal.state === "lost" || terminal.state === "exited") {
        return `write_stdin failed: session not found: ${retainedProcessSessionId}`;
      }
    }
  } catch {
    // A hostile error Proxy must not replace the original safe fault renderer.
  }
  if (error instanceof RoutingMutationOutcomeUnknownError)
    return renderRoutingMutationOutcomeUnknownToolResult(error);
  const details = error instanceof Error ? error.toString() : String(error);
  return `An error occurred while running the tool. Please try again. Error: ${details}`;
}

/**
 * The result of a call that the routed sandbox refused before anything
 * started, because the session moved to a route this attempt cannot serve
 * while the call's step was running. The next step runs on the new route.
 */
export const ROUTE_MOVED_CALL_NOT_STARTED =
  "Not run: this chat moved to another machine during this step, so this call did not start. The next step runs on that machine; call it again there if it is still needed.";

/** A route move this attempt cannot serve, refused before dispatch. Walks only
 * structural `cause` and AggregateError links, never message text. */
export function isRouteMoveRefusal(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let inspected = 0; pending.length > 0 && inspected < 16; inspected += 1) {
    const current = pending.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof RoutingWorkspaceRootChangedError) return true;
    if (
      current instanceof ActiveBackendUnresolvableError &&
      current.code === "home_unavailable_this_turn"
    )
      return true;
    if (current instanceof AggregateError) pending.push(...current.errors);
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
  }
  return false;
}

/** A call refused by a route move before any of its operations resolved a
 * route started nothing: return that as its result, so the step settles with
 * a certain outcome for every call and the attempt ends at the next model
 * request. A refusal after the call already reached a route still fails.
 * `scopeFor` gives each call's routed-call scope, so an attempt that ends can
 * read and settle it. */
function withRouteMoveContainment(
  tool: FunctionTool,
  scopeFor: (details: ToolCallDetails | undefined) => RoutedCallScope,
): FunctionTool {
  return {
    ...tool,
    invoke: (runContext, input, details) =>
      runToolCallWithSandboxTiming(runContext, details?.toolCall?.callId, () =>
        runRoutedToolCall(
          () => tool.invoke(runContext, input, details),
          isRouteMoveRefusal,
          () => ROUTE_MOVED_CALL_NOT_STARTED,
          scopeFor(details),
        ),
      ),
  };
}

function safeProcessIdentity(raw: string): ShellProcessIdentity | null {
  if (parseExecBannerExitCode(raw) !== 0) return null;
  const match = execOutput(raw)
    .trim()
    .match(/^(\d+)\s+(\d+)$/);
  if (!match) return null;
  const pid = Number.parseInt(match[1]!, 10);
  const processGroupId = Number.parseInt(match[2]!, 10);
  return Number.isSafeInteger(pid) &&
    Number.isSafeInteger(processGroupId) &&
    pid > 1 &&
    processGroupId > 1
    ? { pid, processGroupId }
    : null;
}

function identityGuardScript(
  state: ActiveShellSession,
  body: string,
  missingIdentityExitCode: number,
): string {
  const identity = state.identity;
  if (!identity || !state.token) return `exit ${missingIdentityExitCode}`;
  const token = singleQuote(state.token);
  return [
    ...processInspectionCommandLines(),
    `__opengeni_pid=${identity.pid}`,
    `__opengeni_pgid=${identity.processGroupId}`,
    `__opengeni_token=${token}`,
    // The randomized token lands late in the wrapped command line. Procps needs
    // `-ww` to avoid terminal-width truncation; minimal Linux images may omit ps,
    // so the same exact command line is read from /proc instead.
    `__opengeni_args="$(__opengeni_process_args "$__opengeni_pid")" || exit ${missingIdentityExitCode}`,
    'case "$__opengeni_args" in *"$__opengeni_token"*) ;; *) exit 0 ;; esac',
    `__opengeni_live_pgid="$(__opengeni_process_group_id "$__opengeni_pid")" || exit ${missingIdentityExitCode}`,
    '[ "$__opengeni_live_pgid" = "$__opengeni_pgid" ] || exit 0',
    body,
  ].join("\n");
}

function wrapComputer<T extends object>(
  computer: T,
  track: <U>(operation: () => Promise<U>) => Promise<U>,
): T {
  const wrapped = Object.create(Object.getPrototypeOf(computer)) as T & Record<string, unknown>;
  const wrappedRecord = wrapped as Record<string, unknown>;
  Object.assign(wrapped, computer);
  for (const method of [
    "initRun",
    "screenshot",
    "click",
    "doubleClick",
    "scroll",
    "type",
    "wait",
    "move",
    "keypress",
    "drag",
  ] as const) {
    const original = (computer as Record<string, unknown>)[method];
    if (typeof original !== "function") continue;
    wrappedRecord[method] = (...args: unknown[]) =>
      track(async () => await original.apply(computer, args));
  }
  return wrapped;
}

/** The calls a turn has in flight, and when all of them have ended. @internal */
abstract class TurnToolCalls {
  protected cancelled = false;
  protected readonly observationCancellation = new AbortController();
  protected reason: unknown;
  protected readonly inFlight = new Set<Promise<unknown>>();
  protected readonly shellSessions = new Map<number, ActiveShellSession>();
  /** See setForegroundWaitYield. */
  protected foregroundWaitYield = false;
  protected readonly pendingShellStarts = new Set<PendingShellStart>();
  protected readonly remoteExecs = new Set<ActiveRemoteExec>();
  /** See handOffRemoteOperations. */
  protected remoteHandOff = false;
  protected rawExecInvoke: FunctionToolInvoke | null = null;
  protected rawWriteInvoke: FunctionToolInvoke | null = null;
  protected drainPromise: Promise<void> | null = null;
  protected readonly signal: AbortSignal | undefined;
  /** See TurnToolCancellationControllerOptions.abandonSignal. */
  protected readonly abandonSignal: AbortSignal | undefined;
  protected readonly onAbort = (): void => this.cancel(this.signal?.reason);
  protected readonly shellMarkerDirectory: string;
  protected readonly secretResolver: SecretResolver | null;
  /** Keeps values this attempt delivers out of git commits and pushes. */
  protected readonly leakGuard: SecretLeakGuard | null;
  protected readonly credentials: CredentialEnvironment | null;
  protected readonly secretFileSessions = new Set<CommandCancellationSession>();
  /** Routed-call scopes of this attempt's `exec_command` calls, by call id. */
  private readonly commandCallScopes = new Map<string, RoutedCallScope>();

  constructor(signal?: AbortSignal, options: TurnToolCancellationControllerOptions = {}) {
    this.signal = signal;
    this.abandonSignal = options.abandonSignal;
    const temporaryDirectory = options.sandboxTemporaryDirectory || "/tmp";
    this.shellMarkerDirectory = posix.join(temporaryDirectory, "opengeni-turn-shell");
    const resolver = options.secretResolver ?? null;
    this.leakGuard = resolver
      ? new SecretLeakGuard(
          options.secretLedgerKey ?? secretLedgerKeyFor(null),
          resolver.principal.workspaceId,
        )
      : null;
    this.secretResolver = resolver && this.leakGuard ? this.leakGuard.wrapResolver(resolver) : null;
    this.credentials = options.credentials ?? null;
    if (signal?.aborted) {
      this.cancel(signal.reason);
    } else {
      signal?.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  /** Every retry and poll interval of this controller. Once the owner abandons
   * the attempt, the interval rejects with the abandonment reason, so no
   * observation or cancellation loop outlives its owner. */
  protected async pause(milliseconds: number): Promise<void> {
    const abandon = this.abandonSignal;
    if (!abandon) return await delay(milliseconds);
    abandon.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbandon = (): void => {
        clearTimeout(timer);
        reject(abandon.reason);
      };
      const timer = setTimeout(() => {
        abandon.removeEventListener("abort", onAbandon);
        resolve();
      }, milliseconds);
      abandon.addEventListener("abort", onAbandon, { once: true });
    });
  }

  outstandingWriters(): ReturnType<NonNullable<TurnToolCancellationFence["outstandingWriters"]>> {
    return [
      { kind: "tool_call" as const, count: this.inFlight.size },
      { kind: "shell_session" as const, count: this.shellSessions.size },
      { kind: "pending_shell_start" as const, count: this.pendingShellStarts.size },
      { kind: "remote_operation" as const, count: this.remoteExecs.size },
    ].filter(({ count }) => count > 0);
  }

  setForegroundWaitYield(active: boolean): void {
    this.foregroundWaitYield = active;
    // A remote operation waits in its provider in one block: ask it to return
    // its background handle now instead of at the end of its window.
    if (active) for (const remoteExec of this.remoteExecs) remoteExec.requestYield();
  }

  settleCommandCallsNotStarted(): string[] {
    const settled: string[] = [];
    for (const [callId, scope] of this.commandCallScopes) {
      if (settleRoutedCallNotStarted(scope)) settled.push(callId);
    }
    return settled;
  }

  protected routedCallScope(tool: FunctionTool, details: ToolCallDetails | undefined) {
    const callId = details?.toolCall?.callId;
    if (tool.name !== "exec_command" || typeof callId !== "string" || callId.length === 0) {
      return newRoutedCallScope();
    }
    // A call id invoked again shares its scope: the id is settled as not
    // started only if no invocation of it got past route resolution.
    const existing = this.commandCallScopes.get(callId);
    if (existing) return existing;
    const scope = newRoutedCallScope();
    this.commandCallScopes.set(callId, scope);
    return scope;
  }

  protected async correlatedInvoke(
    invoke: FunctionToolInvoke,
    runContext: Parameters<FunctionToolInvoke>[0],
    input: string,
    details: Parameters<FunctionToolInvoke>[2],
  ) {
    const callId = details?.toolCall?.callId;
    return callId
      ? await runWithToolCallCorrelation(
          callId,
          async () => await invoke(runContext, input, details),
        )
      : await invoke(runContext, input, details);
  }

  protected track<T>(operation: () => Promise<T>): Promise<T> {
    if (this.cancelled) return Promise.reject(cancellationError(this.reason));
    const promise = Promise.resolve().then(async () => {
      if (this.cancelled) throw cancellationError(this.reason);
      return await operation();
    });
    return this.retainInFlight(promise);
  }

  protected retainInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    void promise
      .finally(() => {
        this.inFlight.delete(promise);
      })
      .catch(() => undefined);
    return promise;
  }
  abstract cancel(reason?: unknown): void;
}

/** The shell processes a turn started: finding them again, proving who they are and stopping them. @internal */
abstract class TurnShellProcesses extends TurnToolCalls {
  protected registerPendingShellStart(input: {
    markerPath: string;
    token: string;
    runContext: Parameters<FunctionToolInvoke>[0];
    execInvoke: FunctionToolInvoke;
    session: CommandCancellationSession | null;
    cancelProviderStart: (() => Promise<void>) | null;
  }): PendingShellStart {
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const entry: PendingShellStart = {
      ...input,
      supervision: { managed: false },
      cancellationPath: shellCancellationPath(input.markerPath),
      retainedHandoff: false,
      settled: false,
      settledPromise,
      settle: (retainedSessionId) => {
        if (entry.settled) return;
        // A returned banner or rejected transport is not physical proof. Only
        // registration on the original retained route transfers cancellation
        // to shellSessions; unknown starts still require the tombstone helper.
        entry.retainedHandoff =
          retainedSessionId !== undefined &&
          this.shellSessions.get(retainedSessionId)?.processSession != null;
        entry.settled = true;
        resolveSettled();
        this.pendingShellStarts.delete(entry);
      },
      cancellation: null,
    };
    this.pendingShellStarts.add(entry);
    return entry;
  }

  protected cancelPendingShellStart(state: PendingShellStart): Promise<void> {
    state.cancellation ??= this.cancelPendingShellStartOnce(state).finally(() => {
      state.cancellation = null;
    });
    return state.cancellation;
  }

  private async cancelPendingShellStartOnce(state: PendingShellStart): Promise<void> {
    if (state.cancelProviderStart && !state.settled) {
      // Modal rotates only the command-router transport, preserving the exact
      // sandbox. That makes the lost TaskExecStart promise reject instead of
      // retaining the turn forever. A failed rotation is ambiguous and retries.
      while (!state.settled) {
        try {
          await state.cancelProviderStart();
          break;
        } catch {
          await Promise.race([state.settledPromise, this.pause(SHELL_POLL_MS)]);
        }
      }
    }

    if (state.supervision.managed) {
      // A native start is idle until durable retention. Its exact locator is
      // handed to shellSessions even on ambiguous promotion/release; wait for
      // that handoff, then the ordinary drain invokes pidfd supervision. Never
      // select a numeric-PID helper for this invocation.
      await state.settledPromise;
      return;
    }

    // Give the SAME original start's registration a chance to finish before
    // issuing a new helper. Only retainedHandoff, never this elapsed interval,
    // permits skipping the tombstone/physical proof path.
    if (!state.settled) await Promise.race([state.settledPromise, this.pause(SHELL_POLL_MS)]);

    // The transport can be cancelled after Modal accepted the process. Publish
    // the token-specific in-box tombstone first, then terminate only the PGID
    // whose command line contains the same token. Exit 0 is exact absence;
    // every other result retries and keeps quiescence closed. Once this exact
    // start hands off to a retained route, shellSessions owns cancellation;
    // retrying a new ordinary mutation here can be fenced forever after Steer.
    // An already-issued helper must PHYSICALLY settle before making that handoff.
    while (!state.retainedHandoff) {
      try {
        const output = await this.invokePendingShellCancellationCommand(state);
        if (typeof output === "string" && parseExecBannerExitCode(output) === 0) break;
      } catch {
        // A replacement command-router connection can itself fail transiently.
      }
      await this.pause(SHELL_POLL_MS);
    }

    // Transport settlement is still mandatory. Process-group absence does not
    // turn a pending provider promise into completion.
    await state.settledPromise;
  }

  private invokePendingShellCancellationCommand(state: PendingShellStart): Promise<unknown> {
    // Original start registration can remove pendingShellStarts while this
    // helper is still live. Keep its independent physical join in inFlight,
    // including across a rejected drain/reconciliation of another command.
    return this.retainInFlight(this.settlePendingShellCancellationCommand(state));
  }

  private async settlePendingShellCancellationCommand(state: PendingShellStart): Promise<unknown> {
    const command = pendingShellCancellationCommand(state);
    const dispatchProof: { admissionRefusal?: { error: unknown } } = {};
    // SDK errorFunction may erase an exact retained locator. The same routing
    // session's direct exec preserves typed uncertainty and ordinary admission;
    // it does not bypass the writer fence or select a different backend.
    const observation = Promise.resolve()
      .then(async () =>
        state.session?.execCommand
          ? await state.session.execCommand(shellHelperArgs(command), {
              onMutationAdmissionRefused: (error) => {
                dispatchProof.admissionRefusal = { error };
              },
            })
          : await state.execInvoke(state.runContext, shellHelperInput(command), undefined),
      )
      .then(
        (output) => ({ kind: "fulfilled" as const, output }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      );

    let providerCancellation: Promise<void> | null = null;
    let outcome = await Promise.race([
      observation,
      this.pause(SHELL_HELPER_YIELD_MS).then(() => null),
    ]);
    while (outcome === null && state.cancelProviderStart) {
      // The proof helper uses the same Modal TaskExecStart transport as the
      // command being cancelled. Rotate that isolated start too when it fails
      // to return within its requested helper yield; otherwise the cleanup
      // command can recreate the original pre-yield deadlock. The provider
      // request is rejection-contained, while both it and `observation` remain
      // inside the authoritative settlement fence.
      if (!providerCancellation) {
        const cancellation = state.cancelProviderStart().catch(() => undefined);
        providerCancellation = cancellation;
        void cancellation.then(() => {
          if (providerCancellation === cancellation) providerCancellation = null;
        });
      }
      await Promise.race([observation, providerCancellation, this.pause(SHELL_POLL_MS)]);
      outcome = await Promise.race([observation, this.pause(SHELL_POLL_MS).then(() => null)]);
    }

    outcome ??= await observation;
    if (providerCancellation) await providerCancellation;
    if (
      outcome.kind === "rejected" &&
      ((dispatchProof.admissionRefusal !== undefined &&
        Object.is(dispatchProof.admissionRefusal.error, outcome.error)) ||
        outcome.error instanceof ProviderCommandStartRejectedError ||
        outcome.error instanceof ModalCommandStartNotDispatchedError ||
        outcome.error instanceof ModalCommandStartPreDispatchUnavailableError)
    ) {
      // Call-scoped routing admission proof or typed provider rejection proves
      // THIS helper has no process. Error names/messages alone, another call's
      // refusal, generic transport rejection and rendered errors do not. This
      // releases only this helper join; exact original settlement still owns
      // quiescence, and a later retained handoff stops ordinary-helper retries.
      throw outcome.error;
    }
    if (
      outcome.kind === "fulfilled" &&
      typeof outcome.output === "string" &&
      parseExecBannerExitCode(outcome.output) !== null
    )
      return outcome.output;

    const sessionId =
      outcome.kind === "fulfilled" && typeof outcome.output === "string"
        ? parseExecBannerSessionId(outcome.output)
        : outcome.kind === "rejected" && outcome.error instanceof RoutingMutationOutcomeUnknownError
          ? (outcome.error.retainedProcess?.providerSessionId ?? null)
          : null;
    const session =
      sessionId === null ? null : retainedProcessSession(state.session ?? undefined, sessionId);
    if (sessionId === null || !session?.writeStdinForProcessControl) {
      // No trusted locator means no exact observation/cancellation authority.
      // Preserve the physical fence without replaying an ambiguous helper or
      // fabricating its exit. The worker containment gate remains responsible.
      return await new Promise<never>(() => {});
    }

    const identity = session.retainedProcessIdentity?.(sessionId)?.id;
    if (
      outcome.kind === "rejected" &&
      outcome.error instanceof RoutingMutationOutcomeUnknownError &&
      identity !== undefined &&
      identity !== outcome.error.retainedProcess?.id
    )
      return await new Promise<never>(() => {});
    const typedHandleLoss = hasTypedExecHandleLoss(session, sessionId);
    while (true) {
      if (
        session.hasRetainedProcess?.(sessionId) !== true ||
        (identity !== undefined && session.retainedProcessIdentity?.(sessionId)?.id !== identity)
      )
        return await new Promise<never>(() => {});
      try {
        if (await session.reconcileRetainedProcess?.(sessionId)) return undefined;
      } catch {
        // Reconciliation failure leaves this exact helper registered.
      }
      const read = Promise.resolve()
        .then(
          async () =>
            await session.writeStdinForProcessControl!({
              sessionId,
              chars: "",
              yieldTimeMs: SHELL_POLL_MS,
              maxOutputTokens: 128,
            }),
        )
        .then(
          (output) => ({ kind: "fulfilled" as const, output }),
          () => ({ kind: "rejected" as const }),
        );
      let result;
      do {
        result = await Promise.race([read, this.pause(SHELL_POLL_MS).then(() => null)]);
        if (result !== null) break;
        try {
          if (
            (identity === undefined ||
              session.retainedProcessIdentity?.(sessionId)?.id === identity) &&
            (await session.reconcileRetainedProcess?.(sessionId))
          )
            // Exact reaper proof settles only the helper. It supplies no exit
            // status/token-PGID absence proof for the original command.
            return undefined;
        } catch {
          // A failed durable observation does not settle the helper.
        }
      } while (result === null);
      if (result.kind === "fulfilled" && parseExecBannerExitCode(result.output) !== null)
        return result.output;
      if (
        result.kind === "fulfilled" &&
        !typedHandleLoss &&
        isExecSessionLostBanner(result.output, sessionId)
      )
        return undefined;
      // Retry only empty reads of THIS issued helper, never exec or stdin.
      await this.pause(SHELL_POLL_MS);
    }
  }

  protected registerRemoteExec(
    session: CommandCancellationSession,
    opId: string,
    options: { yieldsToSteer: boolean },
  ): ActiveRemoteExec {
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    let resolveCustody!: () => void;
    const custodyCommitted = new Promise<void>((resolve) => {
      resolveCustody = resolve;
    });
    let cancellation: Promise<void> | null = null;
    let cancellationRequest: Promise<void> | null = null;
    let abandonmentRequest: Promise<void> | null = null;
    let observation: Promise<RemoteOperationObservation | null> | null = null;
    let ownershipTransferPending = false;
    let minted = false;
    let transport: RemoteOperationControl | null =
      session.requiresPinnedRemoteOperationControl?.() === true ? null : session;
    const requestYield = () => {
      if (!options.yieldsToSteer || entry.settled || entry.ownershipTransferred) return;
      transport?.yieldExecCommand?.(opId);
    };
    const entry: ActiveRemoteExec = {
      settled: false,
      ownershipTransferred: false,
      observation: null,
      settledPromise,
      custodyCommitted,
      settle: () => {
        if (entry.settled) return;
        entry.settled = true;
        resolveSettled();
        this.remoteExecs.delete(entry);
      },
      bindTransport: (selected) => {
        if (selected.cancelExecCommand || selected.observeExecCommand) transport = selected;
        // A Steer that arrived before the provider selected this operation.
        if (this.foregroundWaitYield) requestYield();
      },
      requestYield,
      observe: async () => {
        if (entry.observation?.status === "completed") return entry.observation;
        if (ownershipTransferPending) return null;
        const exactTransport = transport;
        if (!exactTransport?.observeExecCommand) return null;
        if (!observation) {
          observation = exactTransport
            .observeExecCommand(opId)
            .then((observed) => {
              entry.observation = observed;
              if (observed.status === "completed") entry.settle();
              return observed;
            })
            .catch(() => null)
            .finally(() => {
              observation = null;
            });
        }
        return await observation;
      },
      startOwnershipTransfer: (transferringOpId) => {
        if (transferringOpId === opId && !entry.settled) ownershipTransferPending = true;
      },
      failOwnershipTransfer: (transferringOpId) => {
        if (transferringOpId === opId) ownershipTransferPending = false;
      },
      releaseCancellationAuthority: (transferredOpId: string) => {
        if (transferredOpId !== opId) return;
        ownershipTransferPending = false;
        entry.ownershipTransferred = true;
        entry.settle();
      },
      settleNotDispatched: (unstartedOpId) => {
        if (unstartedOpId === opId) entry.settle();
      },
      noteMinted: (mintedOpId) => {
        if (mintedOpId === opId) minted = true;
      },
      settleIfNeverMinted: () => {
        if (!minted) entry.settle();
      },
      cancel: () => {
        cancellation ??= (async () => {
          while (!entry.settled) {
            const exactTransport = transport;
            // The live client owns cancellation during adoption. Keep this
            // joined entry until commit or failed cleanup restores control;
            // transfer-start alone must never open the physical fence.
            if (exactTransport && !ownershipTransferPending) {
              if (!cancellationRequest && exactTransport.cancelExecCommand) {
                cancellationRequest = exactTransport
                  .cancelExecCommand(opId)
                  .then((requested) => {
                    // A successful OpCancel response is advisory only. It stops
                    // repeat requests, but never settles the physical fence.
                    if (!requested) cancellationRequest = null;
                  })
                  .catch(() => {
                    cancellationRequest = null;
                  });
              }
              if (!abandonmentRequest && exactTransport.abandonExecCommand) {
                abandonmentRequest = (
                  this.remoteHandOff
                    ? exactTransport.abandonExecCommand(opId, { consumerEnding: true })
                    : exactTransport.abandonExecCommand(opId)
                )
                  .then((committed) => {
                    if (!committed) return;
                    entry.releaseCancellationAuthority(opId);
                    resolveCustody();
                  })
                  .catch(() => undefined)
                  .finally(() => {
                    abandonmentRequest = null;
                  });
              }
              // Reconcile only the original operation. readExisting is
              // observation-only and never OpStarts or final-ACKs its output.
              // A stuck transport read cannot prevent independent durable
              // custody from committing. observe() already coalesces reads;
              // keep the registration until exit proof or committed handoff.
              void entry.observe().catch(() => undefined);
            }
            await Promise.race([entry.settledPromise, this.pause(SHELL_POLL_MS)]);
          }
        })();
        return cancellation;
      },
    };
    this.remoteExecs.add(entry);
    return entry;
  }

  protected cancelShellSession(state: ActiveShellSession): Promise<void> {
    state.cancellation ??= this.cancelShellSessionOnce(state).finally(() => {
      state.cancellation = null;
    });
    return state.cancellation;
  }

  private async reconcileSettledShellSession(state: ActiveShellSession): Promise<boolean> {
    try {
      if (await state.processSession?.reconcileRetainedProcess?.(state.sessionId)) {
        this.shellSessions.delete(state.sessionId);
        return true;
      }
    } catch {
      // A failed durable read is not exit proof; keep physical cancellation live.
    }
    return false;
  }

  private async awaitShellControl<T>(
    state: ActiveShellSession,
    operation: Promise<T>,
  ): Promise<{ reconciled: true } | { reconciled: false; value: T }> {
    if (!state.processSession?.reconcileRetainedProcess)
      return { reconciled: false, value: await operation };
    // These are idempotent control observations/cancellation, never the original
    // command. A late failure is contained if independent physical proof wins.
    const observed = operation.then(
      (value) => ({ kind: "resolved" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    while (true) {
      const result = await Promise.race([
        observed,
        this.pause(SHELL_POLL_MS).then(() => ({ kind: "pending" as const })),
      ]);
      if (result.kind === "resolved") return { reconciled: false, value: result.value };
      if (result.kind === "rejected") throw result.error;
      if (await this.reconcileSettledShellSession(state)) return { reconciled: true };
    }
  }

  private async cancelShellSessionOnce(state: ActiveShellSession): Promise<void> {
    if (await this.reconcileSettledShellSession(state)) return;
    // Native supervision is authoritative for supported commands. Never run a
    // numeric PID/PGID helper against a supervised invocation, even when its
    // original shell wrapper happened to create a legacy marker.
    const nativeCancellation = await this.awaitShellControl(
      state,
      Promise.resolve(
        state.processSession?.cancelSupervisedCommand?.(state.sessionId, "explicit_stop"),
      ),
    );
    if (nativeCancellation.reconciled) return;
    if (nativeCancellation.value) {
      while (state.processSession?.hasRetainedProcess?.(state.sessionId) === true) {
        if (await this.rawWrite(state, "", SHELL_POLL_MS)) {
          await this.forgetShellSessionAfterExactSettlement(state);
          return;
        }
        await this.pause(SHELL_POLL_MS);
      }
      this.shellSessions.delete(state.sessionId);
      return;
    }
    // A session inherited from an older/unwrapped invocation has no durable
    // process marker. Ctrl-C + provider completion is the only safe generic
    // authority available for that legacy shape.
    if (!state.markerPath) {
      while (true) {
        if (
          (state.writeInvoke || state.processSession?.writeStdinForProcessControl) &&
          (await this.rawWrite(state, "\u0003", SHELL_POLL_MS))
        ) {
          await this.forgetShellSessionAfterExactSettlement(state);
          return;
        }
        await this.pause(SHELL_POLL_MS);
      }
    }

    // Retained processes have an exact backend-pinned control surface and a
    // durable provider-session settlement. Collapse the marker read, token/PGID
    // validation, TERM/KILL escalation, and group-absence proof into one in-box
    // helper; then perform the one mandatory provider-session settlement poll.
    // This is the normal Modal path and avoids serial control-plane latency
    // without weakening either proof.
    if (
      state.token &&
      state.processSession?.execCommandForProcessControl &&
      state.processSession.writeStdinForProcessControl
    ) {
      while (state.processSession.hasRetainedProcess?.(state.sessionId) === true) {
        if (await this.reconcileSettledShellSession(state)) return;
        try {
          const control = await this.awaitShellControl(
            state,
            state.processSession.execCommandForProcessControl(
              state.sessionId,
              shellHelperArgs(retainedShellCancellationCommand(state)),
            ),
          );
          if (control.reconciled) return;
          const exitCode = parseExecBannerExitCode(control.value);
          if (exitCode === 0 || exitCode === RETAINED_SHELL_MARKER_PENDING_EXIT_CODE) {
            await this.forgetShellSessionAfterExactSettlement(state);
            return;
          }
        } catch {
          // Transport, inspection, or signalling ambiguity is never absence
          // proof. Keep the exact retained route and retry idempotently.
        }
        await this.pause(SHELL_POLL_MS);
      }
      this.shellSessions.delete(state.sessionId);
      return;
    }

    // Capture PID/PGID BEFORE Ctrl-C. A foreground child may ignore INT/TERM
    // while its supervising shell exits; provider-session completion alone is
    // therefore not proof that the whole process group stopped.
    while (!state.identity) {
      state.identity = await this.readIdentity(state);
      if (state.identity) break;
      if (state.writeInvoke || state.processSession?.writeStdinForProcessControl) {
        const completed = await this.rawWrite(state, "", SHELL_POLL_MS);
        if (completed) {
          await this.forgetShellSessionAfterExactSettlement(state);
          return;
        }
      }
      await this.pause(SHELL_POLL_MS);
    }

    if (!(await this.identityAlive(state))) {
      await this.forgetShellSessionAfterExactSettlement(state);
      return;
    }

    // A retained provider session must remain pinned until its process group is
    // absent. Polling it first could settle/delete the durable route while an
    // ignored-signal descendant still lives, making the exact helper backend
    // unavailable. Generic interactive sessions retain their Ctrl-C fast path;
    // pipe-mode commands never receive terminal control bytes.
    if (!state.processSession && state.writeInvoke && state.interactive) {
      await this.rawWrite(state, "\u0003", SHELL_POLL_MS);
      if (!(await this.identityAlive(state))) {
        await this.forgetShellSessionAfterExactSettlement(state);
        return;
      }
    }

    await this.signalIdentity(state, "TERM");
    for (let attempt = 0; attempt < SHELL_GRACEFUL_POLLS; attempt++) {
      if (!state.processSession && state.writeInvoke) {
        await this.rawWrite(state, "", SHELL_POLL_MS);
      }
      if (!(await this.identityAlive(state))) {
        await this.forgetShellSessionAfterExactSettlement(state);
        return;
      }
    }

    await this.signalIdentity(state, "KILL");
    while (await this.identityAlive(state)) {
      if (!state.processSession && state.writeInvoke) {
        await this.rawWrite(state, "", SHELL_POLL_MS);
      }
      // A transient helper failure must not turn the first KILL into a single
      // best-effort shot. Re-issue it until the process group is provably gone.
      await this.signalIdentity(state, "KILL");
      await this.pause(SHELL_POLL_MS);
    }
    await this.forgetShellSessionAfterExactSettlement(state);
  }

  private async forgetShellSessionAfterExactSettlement(state: ActiveShellSession): Promise<void> {
    // OS process-group absence is necessary but not sufficient for a routed
    // retained process. One final exact provider-session poll must publish an
    // exit/loss proof and durably settle the process holder before tracking is
    // removed. Settlement failure keeps hasRetainedProcess true and retries.
    while (state.processSession?.hasRetainedProcess?.(state.sessionId) === true) {
      if (await this.rawWrite(state, "", SHELL_POLL_MS)) break;
      await this.pause(SHELL_POLL_MS);
    }
    this.shellSessions.delete(state.sessionId);
  }

  private async rawWrite(
    state: ActiveShellSession,
    chars: string,
    yieldTimeMs: number,
  ): Promise<boolean> {
    if (await this.reconcileSettledShellSession(state)) return true;
    if (!state.writeInvoke && !state.processSession?.writeStdinForProcessControl) return false;
    try {
      const control = await this.awaitShellControl(
        state,
        state.processSession?.writeStdinForProcessControl
          ? state.processSession.writeStdinForProcessControl({
              sessionId: state.sessionId,
              chars,
              yieldTimeMs,
              maxOutputTokens: 128,
            })
          : state.writeInvoke!(
              state.runContext,
              JSON.stringify({
                session_id: state.sessionId,
                chars,
                yield_time_ms: yieldTimeMs,
                max_output_tokens: 128,
              }),
              undefined,
            ),
      );
      if (control.reconciled) return true;
      const output = control.value;
      if (typeof output !== "string") return false;
      // Preserve legacy missing-handle classification only where the adapter
      // has no typed loss contract. Otherwise only metadata can prove exit.
      if (!state.typedHandleLoss && isExecSessionLostBanner(output, state.sessionId)) return true;
      if (parseExecBannerSessionId(output) === state.sessionId) return false;
      if (parseExecBannerExitCode(output) !== null) return true;
    } catch {
      // A transient provider/control-plane failure is not evidence that the
      // remote process stopped. The identity probe/escalation remains the
      // authority and retries until it can prove quiescence.
    }
    return false;
  }

  private async readIdentity(state: ActiveShellSession): Promise<ShellProcessIdentity | null> {
    if (!state.markerPath) return null;
    try {
      const command = `command cat ${singleQuote(state.markerPath)} 2>/dev/null`;
      const output = state.processSession?.execCommandForProcessControl
        ? await state.processSession.execCommandForProcessControl(
            state.sessionId,
            shellHelperArgs(command),
          )
        : await state.execInvoke(state.runContext, shellHelperInput(command), undefined);
      return typeof output === "string" ? safeProcessIdentity(output) : null;
    } catch {
      return null;
    }
  }

  private async identityAlive(state: ActiveShellSession): Promise<boolean> {
    const script = state.identityValidated
      ? [
          `__opengeni_pgid=${state.identity?.processGroupId ?? 0}`,
          'command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit 75',
          "exit 0",
        ].join("\n")
      : identityGuardScript(
          state,
          'command kill -0 "-$__opengeni_pgid" 2>/dev/null && exit 75\nexit 0',
          76,
        );
    try {
      const output = state.processSession?.execCommandForProcessControl
        ? await state.processSession.execCommandForProcessControl(
            state.sessionId,
            shellHelperArgs(script),
          )
        : await state.execInvoke(state.runContext, shellHelperInput(script), undefined);
      if (typeof output !== "string") return true;
      const exitCode = parseExecBannerExitCode(output);
      if (exitCode === 75) {
        state.identityValidated = true;
        return true;
      }
      return exitCode !== 0;
    } catch {
      return true;
    }
  }

  private async signalIdentity(state: ActiveShellSession, signal: "TERM" | "KILL"): Promise<void> {
    const script = state.identityValidated
      ? `command kill -${signal} "-${state.identity?.processGroupId ?? 0}" 2>/dev/null || exit 76`
      : identityGuardScript(
          state,
          `command kill -${signal} "-$__opengeni_pgid" 2>/dev/null || exit 76\nexit 0`,
          76,
        );
    try {
      if (state.processSession?.execCommandForProcessControl) {
        await state.processSession.execCommandForProcessControl(
          state.sessionId,
          shellHelperArgs(script),
        );
      } else {
        await state.execInvoke(state.runContext, shellHelperInput(script), undefined);
      }
    } catch {
      // Confirmation is performed by identityAlive(). A failed signal helper
      // never opens the fence; it is retried/escalated until the process is gone.
    }
  }
}

/** Stops a turn's calls and waits until nothing it started is still running. @internal */
class TurnToolDrain extends TurnShellProcesses {
  cancel(reason?: unknown): void {
    if (!this.cancelled) {
      this.cancelled = true;
      this.reason = reason;
      this.observationCancellation.abort(cancellationError(reason));
      this.signal?.removeEventListener("abort", this.onAbort);
    }
    void this.ensureDrain().catch(() => undefined);
  }

  async waitForQuiescence(): Promise<void> {
    this.cancel(this.reason);
    await this.ensureDrain();
  }

  handOffRemoteOperations(): void {
    // Running cancellation loops read this on their next custody request.
    this.remoteHandOff = true;
  }

  /**
   * Wait for a remote operation's foreground invocation, unless cancellation
   * commits the operation to durable custody first (handOffRemoteOperations):
   * then the invocation ends as cancelled and the provider wait finishes, or
   * dies with its worker, on its own. Its result has no reader either way.
   */
  protected async untilRemoteCustody<T>(
    remoteExec: ActiveRemoteExec | null,
    operation: Promise<T>,
  ): Promise<T> {
    if (!remoteExec) return await operation;
    const outcome = await Promise.race([
      operation.then((value) => ({ kind: "returned" as const, value })),
      remoteExec.custodyCommitted.then(() => ({ kind: "custody" as const })),
    ]);
    if (outcome.kind === "custody") throw cancellationError(this.reason);
    return outcome.value;
  }

  async clearSecretFiles(): Promise<void> {
    const sessions = [...this.secretFileSessions];
    this.secretFileSessions.clear();
    // One unavailable backend must not prevent cleanup on the others. Observe
    // every rejection even when another provider never answers.
    await Promise.all(sessions.map(async (session) => await session.clearSecretFilesForAttempt!()));
  }

  private ensureDrain(): Promise<void> {
    if (!this.drainPromise) {
      const drain = this.drain();
      this.drainPromise = drain;
      void drain.catch(() => {
        // A bounded observation failure is not a quiescence receipt. Preserve
        // every registration, but allow a later drain to observe its SAME
        // native helper instead of permanently caching a rejected promise.
        if (this.drainPromise === drain) this.drainPromise = null;
      });
    }
    return this.drainPromise;
  }

  private async drain(): Promise<void> {
    while (true) {
      // An abandoned attempt keeps every registration (nothing here is exit
      // proof); its owner hands them to durable custody instead. Its remote
      // op-stream commands still get their idempotent OpCancel once: it does
      // not go through the refused provider path and stops a Connected Machine
      // command that would otherwise run until its own timeout.
      if (this.abandonSignal?.aborted) {
        for (const exec of this.remoteExecs) {
          void Promise.resolve()
            .then(async () => await exec.cancel())
            .catch(() => undefined);
        }
        this.abandonSignal.throwIfAborted();
      }
      // Op-stream commands (connected/self-hosted machines) do not yield a PTY
      // session id. Issue their idempotent OpCancel first so the in-flight tool
      // promise can physically settle; cancellation-before-start is tombstoned
      // by the runner and therefore cannot race into a late process spawn.
      const remoteCancellations = [...this.remoteExecs].map(async (exec) => await exec.cancel());
      const pendingStartCancellations = [...this.pendingShellStarts].map(
        async (start) => await this.cancelPendingShellStart(start),
      );
      if (remoteCancellations.length > 0 || pendingStartCancellations.length > 0) {
        await Promise.all([...remoteCancellations, ...pendingStartCancellations]);
      }

      const sessions = [...this.shellSessions.values()];
      if (sessions.length > 0) {
        await Promise.all(sessions.map(async (session) => await this.cancelShellSession(session)));
      }

      const inFlight = [...this.inFlight];
      if (inFlight.length > 0) {
        await Promise.allSettled(inFlight);
      }

      if (
        this.inFlight.size === 0 &&
        this.shellSessions.size === 0 &&
        this.pendingShellStarts.size === 0 &&
        this.remoteExecs.size === 0
      )
        return;
    }
  }
}

/** Runs commands of the turn itself, not of the model. @internal */
class TurnSandboxCommands extends TurnToolDrain {
  runSandboxCommand(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
  ): Promise<unknown> {
    return this.runSandboxCommandInternal(session, args, false);
  }

  async runSandboxCommandStructured(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
  ): Promise<TurnSandboxCommandResult> {
    return (await this.runSandboxCommandInternal(session, args, true)) as TurnSandboxCommandResult;
  }

  /** Filesystem protocols need complete output and non-PTY execution. Reuse
   * the pending-start/physical cancellation registration, not the model wait
   * or background-adoption path, and only consume original terminal proof. */
  async runSandboxCommandSynchronous(
    session: ChannelASession,
    args: ChannelAExecArgs,
  ): Promise<SynchronousCommandResult> {
    const definedArgs: TurnSandboxCommandArgs = {
      cmd: args.cmd,
      tty: false,
      ...(args.workdir !== undefined ? { workdir: args.workdir } : {}),
      ...(args.shell !== undefined ? { shell: args.shell } : {}),
      ...(args.login !== undefined ? { login: args.login } : {}),
      ...(args.runAs !== undefined ? { runAs: args.runAs } : {}),
      ...(args.yieldTimeMs !== undefined ? { yieldTimeMs: args.yieldTimeMs } : {}),
      ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
    };
    return (await withNativeSynchronousCommandCollection(session, () =>
      this.runSandboxCommandInternal(session, definedArgs, true, true),
    )) as SynchronousCommandResult;
  }

  private runSandboxCommandInternal(
    session: TurnSandboxCommandSession,
    args: TurnSandboxCommandArgs,
    structured: boolean,
    lossless = false,
  ): Promise<unknown> {
    return this.track(async () => {
      const startedAt = performance.now();
      if (!session.exec && !session.execCommand) {
        throw new Error("Sandbox session does not support command execution");
      }
      const lifecycleRunContext = {} as Parameters<FunctionToolInvoke>[0];

      const invokeExecNative = async (input: string): Promise<unknown> => {
        const parsed = parsedObject(input);
        if (!parsed || typeof parsed.cmd !== "string") {
          throw new Error("Sandbox lifecycle command input was invalid");
        }
        const commandArgs: TurnSandboxCommandArgs = {
          cmd: parsed.cmd,
          ...(typeof parsed.workdir === "string" ? { workdir: parsed.workdir } : {}),
          ...(typeof parsed.shell === "string" ? { shell: parsed.shell } : {}),
          ...(typeof parsed.login === "boolean" ? { login: parsed.login } : {}),
          ...(typeof parsed.tty === "boolean" ? { tty: parsed.tty } : {}),
          ...(typeof parsed.yield_time_ms === "number"
            ? { yieldTimeMs: parsed.yield_time_ms }
            : {}),
          ...(typeof parsed.max_output_tokens === "number"
            ? { maxOutputTokens: parsed.max_output_tokens }
            : {}),
          ...(typeof parsed.run_as === "string" ? { runAs: parsed.run_as } : {}),
        };
        // Provider PTY/session semantics live on execCommand (the same surface
        // used by the SDK shell tool). Some providers expose a lower-level exec
        // that waits for natural completion even when tty/yield are supplied;
        // choosing it here would put lifecycle setup back outside the <=2s
        // Steer/Pause boundary. Connected machines advertise no PTY and use the
        // structured exec path so their durable OpCancel correlation is retained.
        const result =
          session.supportsPty?.() !== false && session.execCommand
            ? await session.execCommand(commandArgs)
            : session.exec
              ? await session.exec(commandArgs)
              : await session.execCommand!(commandArgs);
        return result;
      };
      const invokeExec: FunctionToolInvoke = async (_runContext, input) =>
        nativeCommandBanner(await invokeExecNative(input));
      // `signal` stops only this runner's own eager reads when the turn is
      // cancelled. The registered shell's control reads (the writer drain's
      // exit proof) must never carry it: after a cancellation it is always
      // aborted, and a command that exited on its own, whose wrapper already
      // removed its identity marker, could then never be proven settled.
      const lifecycleWrite = (signal?: AbortSignal): FunctionToolInvoke | null =>
        session.writeStdin || session.writeStdinForProcessControl
          ? async (_runContext, input) => {
              const parsed = parsedObject(input);
              if (!parsed || typeof parsed.session_id !== "number") {
                throw new Error("Sandbox lifecycle stdin input was invalid");
              }
              const directArgs = {
                sessionId: parsed.session_id,
                ...(signal ? { signal } : {}),
                ...(typeof parsed.chars === "string" ? { chars: parsed.chars } : {}),
                ...(typeof parsed.yield_time_ms === "number"
                  ? { yieldTimeMs: parsed.yield_time_ms }
                  : {}),
                ...(typeof parsed.max_output_tokens === "number"
                  ? { maxOutputTokens: parsed.max_output_tokens }
                  : {}),
              };
              if (
                session.hasRetainedProcess?.(parsed.session_id) === true &&
                session.writeStdinForProcessControl
              ) {
                return await session.writeStdinForProcessControl(directArgs);
              }
              if (!session.writeStdin) {
                throw new Error(
                  "Sandbox lifecycle command yielded an unretained session without stdin support",
                );
              }
              return await session.writeStdin!(directArgs);
            }
          : null;
      const invokeWrite = lifecycleWrite(this.observationCancellation.signal);
      const controlWrite = lifecycleWrite();
      const correlationId = `turn_lifecycle_${crypto.randomUUID()}`;
      const useRemoteOpCancellation = await usesRemoteOperationCancellation(session);
      if (this.cancelled) throw cancellationError(this.reason);
      const interactive = args.tty ?? !lossless;
      const remoteExec =
        session.cancelExecCommand && useRemoteOpCancellation
          ? this.registerRemoteExec(session, `${sanitizeOpIdToken(correlationId)}:0`, {
              // A lifecycle command always reports its own exit, never a handle.
              yieldsToSteer: false,
            })
          : null;
      const markerPath = shellMarkerPath(
        crypto.randomUUID(),
        useRemoteOpCancellation ? undefined : this.shellMarkerDirectory,
      );
      const command = useRemoteOpCancellation
        ? args.cmd
        : lossless
          ? cancellableSynchronousShellCommand(args.cmd, markerPath)
          : cancellableShellCommand(args.cmd, markerPath);
      const commandInput = JSON.stringify({
        cmd: command,
        ...(args.workdir ? { workdir: args.workdir } : {}),
        ...(args.shell ? { shell: args.shell } : {}),
        ...(args.login !== undefined ? { login: args.login } : {}),
        ...(args.runAs ? { run_as: args.runAs } : {}),
        tty: useRemoteOpCancellation ? args.tty : interactive,
        yield_time_ms: useRemoteOpCancellation
          ? args.yieldTimeMs
          : cappedYield(args.yieldTimeMs, TURN_PROVIDER_YIELD_SLICE_MS),
        ...(args.maxOutputTokens !== undefined ? { max_output_tokens: args.maxOutputTokens } : {}),
      });
      const pendingStart = useRemoteOpCancellation
        ? null
        : this.registerPendingShellStart({
            markerPath,
            token: markerPath.slice(markerPath.lastIndexOf("/") + 1),
            runContext: lifecycleRunContext,
            execInvoke: invokeExec,
            session,
            cancelProviderStart: session.cancelPendingExecCommand
              ? session.cancelPendingExecCommand.bind(session)
              : null,
          });

      let initialNative: Awaited<ReturnType<FunctionToolInvoke>>;
      try {
        initialNative = await this.untilRemoteCustody(
          remoteExec,
          runWithToolCallCorrelation(
            correlationId,
            async () =>
              await withPendingCommandSupervision(pendingStart?.supervision, () =>
                invokeExecNative(commandInput),
              ),
            {
              onDurableOpIdMinted: (opId) => remoteExec?.noteMinted(opId),
              onDurableOpOwnershipTransferStarted: (opId) =>
                remoteExec?.startOwnershipTransfer(opId),
              onDurableOpOwnershipTransferFailed: (opId) => remoteExec?.failOwnershipTransfer(opId),
              onDurableOpOwnershipTransferred: (opId) =>
                remoteExec?.releaseCancellationAuthority(opId),
              onRemoteOperationNotDispatched: (opId) => remoteExec?.settleNotDispatched(opId),
              onRemoteOperationTransportSelected: (transport) =>
                remoteExec?.bindTransport(transport),
            },
          ),
        );
      } catch (error) {
        remoteExec?.settleIfNeverMinted();
        const retainedProcess =
          !useRemoteOpCancellation && error instanceof RoutingMutationOutcomeUnknownError
            ? error.retainedProcess
            : null;
        const processSession =
          retainedProcess === null
            ? null
            : retainedProcessSession(session, retainedProcess.providerSessionId);
        if (retainedProcess && processSession) {
          // The lifecycle/Channel-A entry point must preserve the same exact
          // process handoff as the model-tool entry point below. A routing
          // session can reject the provider output while its parent promotion
          // is still pending; cancellation retries that promotion on the
          // already-bound backend before draining the physical process.
          this.shellSessions.set(retainedProcess.providerSessionId, {
            sessionId: retainedProcess.providerSessionId,
            markerPath,
            token: markerPath.slice(markerPath.lastIndexOf("/") + 1),
            interactive,
            runContext: lifecycleRunContext,
            execInvoke: invokeExec,
            writeInvoke: controlWrite,
            processSession,
            typedHandleLoss: hasTypedExecHandleLoss(session, retainedProcess.providerSessionId),
            identity: null,
            identityValidated: false,
            cancellation: null,
          });
          pendingStart?.settle(retainedProcess.providerSessionId);
        }
        pendingStart?.settle();
        if (remoteExec && !remoteExec.settled) {
          const observed = await remoteExec.observe();
          if (observed?.status === "completed") {
            if (this.cancelled) throw cancellationError(this.reason);
            if (observed.failure) throw observed.failure;
            initialNative = observed.result;
          } else {
            if (this.cancelled) throw cancellationError(this.reason);
            throw error;
          }
        } else {
          throw error;
        }
      }
      remoteExec?.settleIfNeverMinted();
      const initial = nativeCommandBanner(initialNative);
      const initialResult = nativeCommandResult(initialNative);
      const initialPage = lossless
        ? synchronousCommandPage(
            session as ChannelASession,
            initialNative as string | import("./channel-a").ChannelAExecResult,
          )
        : null;
      if (useRemoteOpCancellation) {
        const hasTerminalReceipt = initialPage
          ? initialPage.exitCode !== null
          : initialResult.exitCode !== null;
        if (hasTerminalReceipt) remoteExec?.settle();
        if (hasTerminalReceipt && this.cancelled && !remoteExec?.ownershipTransferred) {
          throw cancellationError(this.reason);
        }
        if (initialPage) {
          const readProcess =
            session.writeStdinForProcessControl?.bind(session) ?? session.writeStdin?.bind(session);
          let result: SynchronousCommandResult;
          try {
            result = await observeSynchronousCommand(initialPage, async (originalSessionId) => {
              if (!readProcess) {
                throw new Error("Remote command did not report terminal completion");
              }
              const raw = await readProcess({
                sessionId: originalSessionId,
                chars: "",
                yieldTimeMs: TURN_PROVIDER_YIELD_SLICE_MS,
                ...(args.maxOutputTokens !== undefined
                  ? { maxOutputTokens: args.maxOutputTokens }
                  : {}),
              });
              if (typeof raw !== "string") {
                throw new Error("Remote command observation returned an invalid result");
              }
              return synchronousCommandPage(session as ChannelASession, raw, originalSessionId);
            });
          } catch (error) {
            // Output uncertainty does not release joined physical cleanup, but
            // cancellation that already won remains the invocation's result.
            if (this.cancelled && !remoteExec?.ownershipTransferred) {
              throw cancellationError(this.reason);
            }
            throw error;
          }
          // A numeric provider session is an exact observation handle too.
          // Keep the remote cancellation fence until its terminal receipt has
          // been read, then let the caller apply cancellation before success.
          remoteExec?.settle();
          if (this.cancelled && !remoteExec?.ownershipTransferred) {
            throw cancellationError(this.reason);
          }
          return result;
        }
        if (!structured) {
          if (hasTerminalReceipt && this.cancelled && !remoteExec?.ownershipTransferred) {
            throw cancellationError(this.reason);
          }
          return initial;
        }
        if (initialResult.exitCode === null) {
          throw new Error("Sandbox command did not report a terminal exit code");
        }
        const result = {
          stdout: initialResult.stdout,
          stderr: initialResult.stderr,
          exitCode: initialResult.exitCode,
          wallTimeSeconds: Math.max(
            initialResult.wallTimeSeconds,
            (performance.now() - startedAt) / 1_000,
          ),
        } satisfies TurnSandboxCommandResult;
        if (this.cancelled && !remoteExec?.ownershipTransferred) {
          throw cancellationError(this.reason);
        }
        return result;
      }

      const sessionId = parseExecBannerSessionId(initial);
      if (sessionId === null) {
        pendingStart?.settle();
        const hasTerminalInitialReceipt = initialPage
          ? initialPage.exitCode !== null
          : initialResult.exitCode !== null;
        if (this.cancelled && hasTerminalInitialReceipt) throw cancellationError(this.reason);
        if (initialPage)
          return await observeSynchronousCommand(initialPage, async () => {
            throw new Error("Original command has no observation handle");
          });
        if (!structured) return initial;
        if (initialResult.exitCode === null) {
          throw new Error("Sandbox command did not report a terminal exit code");
        }
        return {
          stdout: initialResult.stdout,
          stderr: initialResult.stderr,
          exitCode: initialResult.exitCode,
          wallTimeSeconds: Math.max(
            initialResult.wallTimeSeconds,
            (performance.now() - startedAt) / 1_000,
          ),
        } satisfies TurnSandboxCommandResult;
      }
      const token = markerPath.slice(markerPath.lastIndexOf("/") + 1);
      const state: ActiveShellSession = {
        sessionId,
        markerPath,
        token,
        interactive,
        runContext: lifecycleRunContext,
        execInvoke: invokeExec,
        writeInvoke: controlWrite,
        processSession: retainedProcessSession(session, sessionId),
        typedHandleLoss: hasTypedExecHandleLoss(session, sessionId),
        identity: null,
        identityValidated: false,
        cancellation: null,
      };
      this.shellSessions.set(sessionId, state);
      pendingStart?.settle(sessionId);
      if (!invokeWrite) {
        if (initialPage)
          throw new SynchronousCommandOutcomeUnknownError(sessionId, {
            stdout: initialPage.stdout,
            stderr: initialPage.stderr,
          });
        throw new Error("Sandbox lifecycle command yielded without stdin support");
      }
      if (initialPage) {
        let result: SynchronousCommandResult;
        try {
          result = await observeSynchronousCommand(initialPage, async (originalSessionId) => {
            if (this.cancelled) throw cancellationError(this.reason);
            const next = await invokeWrite(
              lifecycleRunContext,
              JSON.stringify({
                session_id: originalSessionId,
                chars: "",
                yield_time_ms: TURN_PROVIDER_YIELD_SLICE_MS,
                ...(args.maxOutputTokens !== undefined
                  ? { max_output_tokens: args.maxOutputTokens }
                  : {}),
              }),
            );
            if (this.cancelled) throw cancellationError(this.reason);
            if (typeof next !== "string")
              throw new Error("Internal command observation returned an invalid result");
            return synchronousCommandPage(session as ChannelASession, next, originalSessionId);
          });
        } catch (error) {
          if (this.cancelled) throw cancellationError(this.reason);
          if (
            error instanceof SynchronousCommandOutcomeUnknownError &&
            isRoutingMutationOutputRejectedError(error.cause)
          )
            throw error.cause;
          throw error;
        }
        this.shellSessions.delete(sessionId);
        return { ...result, wallTimeSeconds: (performance.now() - startedAt) / 1_000 };
      }
      const maxOutputTokens = args.maxOutputTokens ?? 20_000;
      const initialOutput = execOutput(initial);
      let output = initialOutput ? appendBoundedOutput("", initialOutput, maxOutputTokens) : "";
      let stdout = appendBoundedOutput("", initialResult.stdout, maxOutputTokens);
      const stderr = appendBoundedOutput("", initialResult.stderr, maxOutputTokens);
      while (true) {
        if (this.cancelled) throw cancellationError(this.reason);
        const next = await invokeWrite(
          lifecycleRunContext,
          JSON.stringify({
            session_id: sessionId,
            chars: "",
            yield_time_ms: TURN_PROVIDER_YIELD_SLICE_MS,
            max_output_tokens: maxOutputTokens,
          }),
          undefined,
        );
        if (typeof next !== "string") {
          throw new Error("Sandbox lifecycle stdin returned an invalid result");
        }
        if (this.cancelled) throw cancellationError(this.reason);
        const nextOutput = execOutput(next);
        if (nextOutput) {
          output = appendBoundedOutput(output, nextOutput, maxOutputTokens);
          stdout = appendBoundedOutput(stdout, nextOutput, maxOutputTokens);
        }
        const exitCode = parseExecBannerExitCode(next);
        if (exitCode !== null) {
          this.shellSessions.delete(sessionId);
          if (!structured) return completedCommandBanner(exitCode, output);
          return {
            stdout,
            stderr,
            exitCode,
            wallTimeSeconds: (performance.now() - startedAt) / 1_000,
          } satisfies TurnSandboxCommandResult;
        }
        // A conforming provider blocks for the requested yield. This fallback
        // prevents a non-conforming implementation from turning a long setup
        // command into a hot control-plane polling loop.
        await this.pause(SHELL_POLL_MS);
      }
    });
  }
}

class TurnToolCancellationControllerImpl
  extends TurnSandboxCommands
  implements TurnToolCancellationController
{
  wrapTools<T>(tools: T[], session?: CommandCancellationSession): T[] {
    if (this.secretResolver?.enabled && session?.clearSecretFilesForAttempt) {
      this.secretFileSessions.add(session);
    }
    const structuralTools = tools as unknown as Array<Record<string, unknown>>;
    for (const tool of structuralTools) {
      if (tool.type !== "function") continue;
      const functionTool = tool as FunctionTool;
      if (functionTool.name === "exec_command") this.rawExecInvoke = functionTool.invoke;
      if (functionTool.name === "write_stdin") this.rawWriteInvoke = functionTool.invoke;
    }

    const wrapped = structuralTools.map((tool) => {
      if (tool.type === "function")
        return withRouteMoveContainment(
          this.wrapFunctionTool(tool as FunctionTool, session),
          (details) => this.routedCallScope(tool as FunctionTool, details),
        );
      if (tool.type === "apply_patch")
        return this.wrapApplyPatchTool(tool as ApplyPatchTool, session);
      if (tool.type === "computer") return this.wrapComputerTool(tool as ComputerTool);
      return tool;
    });
    const shellTool =
      structuralTools.find((tool) => tool.type === "function" && tool.name === "write_stdin") ??
      structuralTools.find((tool) => tool.type === "function" && tool.name === "exec_command");
    if (shellTool && !structuralTools.some((tool) => tool.name === "command_input")) {
      const write = wrapped.find(
        (tool) => tool.type === "function" && tool.name === "write_stdin",
      ) as FunctionTool | undefined;
      wrapped.push({
        ...shellTool,
        type: "function",
        name: "command_input",
        description:
          "Send nonempty stdin to a native command in this owning context using its numeric session ID. Input is a mutation, not an output read; use command_read for retained output. Connected Machine commands and OpenSandbox arbitrary stdin are unsupported.",
        parameters: {
          type: "object",
          properties: {
            session_id: { type: "integer", minimum: 0 },
            chars: { type: "string", minLength: 1 },
          },
          required: ["session_id", "chars"],
          additionalProperties: false,
        },
        strict: true,
        invoke: (runContext: unknown, raw: string, details?: ToolCallDetails) =>
          this.track(async () => {
            const input = parsedObject(raw);
            if (
              !input ||
              typeof input.session_id !== "number" ||
              !Number.isSafeInteger(input.session_id) ||
              input.session_id < 0 ||
              typeof input.chars !== "string" ||
              !input.chars
            ) {
              return "command_input failed: provide a native session_id and nonempty chars; use command_read for observation";
            }
            try {
              await session?.attachSessionProcess?.(input.session_id);
              if (session?.supportsCommandInput?.(input.session_id) === false) {
                return "command_input unsupported: this retained provider command has no arbitrary stdin capability";
              }
              if (
                !session?.supportsCommandInput &&
                (await session?.commandCancellationTransport?.()) === "remote_operation"
              ) {
                return "command_input unsupported: Connected Machine commands have no stdin transport";
              }
              if (write) {
                const result = await sendCommandInput(
                  {
                    writeStdinForProcessMutation: async (args) => {
                      const output = await write.invoke(
                        runContext,
                        JSON.stringify({
                          session_id: args.sessionId,
                          chars: args.chars,
                          yield_time_ms: args.yieldTimeMs,
                        }),
                        details,
                      );
                      if (typeof output !== "string")
                        throw new Error("Native stdin returned an invalid command result");
                      return output;
                    },
                  },
                  { providerSessionId: input.session_id, chars: input.chars },
                );
                return result.supported
                  ? result.result
                  : `command_input unsupported: ${result.reason}`;
              }
              if (session) {
                const result = await sendCommandInput(session, {
                  providerSessionId: input.session_id,
                  chars: input.chars,
                });
                return result.supported
                  ? result.result
                  : `command_input unsupported: ${result.reason}`;
              }
              return "command_input unsupported: no owning native stdin capability";
            } catch (error) {
              return renderDirectToolFault(error, input.session_id);
            }
          }),
      });
    }
    return wrapped as unknown as T[];
  }

  /** The body of the wrapped `exec_command` (see wrapFunctionTool). */
  private async invokeExecCommand(
    tool: FunctionTool,
    cancellationSession: CommandCancellationSession | undefined,
    runContext: Parameters<FunctionToolInvoke>[0],
    input: Parameters<FunctionToolInvoke>[1],
    details: Parameters<FunctionToolInvoke>[2],
    reportProfileNotes: (notes: string[]) => void,
  ): Promise<Awaited<ReturnType<FunctionToolInvoke>>> {
    const parsed = parsedObject(input);
    if (!parsed || typeof parsed.cmd !== "string") {
      return await this.correlatedInvoke(tool.invoke, runContext, input, details);
    }
    // `background` only selects this call's model-facing wait; no inner layer
    // reads it, so it is removed before the arguments are forwarded.
    const execWait = execCommandForegroundWait(parsed);
    const backgroundArgumentPresent = Object.hasOwn(parsed, "background");
    delete parsed.background;
    const token = crypto.randomUUID();
    const correlationId = details?.toolCall?.callId ?? `turn_exec_${token}`;
    const cancelExecCommand = cancellationSession?.cancelExecCommand;
    // Connected-machine exec is already a durable process-tree op and
    // may run on Windows/macOS/Linux. Its OpCancel needs no POSIX shell
    // wrapper and preserves the user's command byte-for-byte. PTY-backed
    // cloud/local sessions use the portable SDK session + POSIX marker.
    const useRemoteOpCancellation = await usesRemoteOperationCancellation(cancellationSession);
    const markerPath = shellMarkerPath(
      token,
      useRemoteOpCancellation ? undefined : this.shellMarkerDirectory,
    );
    if (this.cancelled) throw cancellationError(this.reason);
    // A git commit or push that would carry a value this sandbox received
    // for a reference is refused before anything resolves or runs.
    const guardRunner = this.leakGuard ? secretLeakGuardRunner(cancellationSession) : null;
    if (this.leakGuard) {
      const refusal = await this.leakGuard.check(
        parsed.cmd,
        guardRunner,
        typeof parsed.workdir === "string" ? parsed.workdir : undefined,
        this.observationCancellation.signal,
      );
      if (refusal !== null) return refusal;
      if (this.cancelled) throw cancellationError(this.reason);
    }
    // Secret references: managed sandboxes always parse the command in
    // POSIX sh (the wrapper below), so splice now; connected machines
    // splice in their own dialect at delivery. Resolution failures are
    // the tool result and nothing is dispatched or recorded.
    let secret: Awaited<ReturnType<typeof prepareSecretExec>>;
    try {
      secret = await prepareSecretExec(parsed.cmd, {
        resolver: this.secretResolver,
        dialect: useRemoteOpCancellation ? null : "posix",
        use: {
          surface: "shell",
          toolName: "exec_command",
          ...(details?.toolCall?.callId ? { sourceCallId: details.toolCall.callId } : {}),
        },
        credentials: this.credentials,
      });
    } catch (error) {
      if (isSecretReferenceError(error)) return error.toModelOutput();
      throw error;
    }
    await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
    if (secret?.notes) reportProfileNotes(secret.notes);
    if (this.cancelled) throw cancellationError(this.reason);
    const commandText = secret?.text ?? parsed.cmd;
    const interactive = parsed.tty !== false;
    const remoteExec =
      cancelExecCommand && useRemoteOpCancellation
        ? this.registerRemoteExec(cancellationSession!, `${sanitizeOpIdToken(correlationId)}:0`, {
            yieldsToSteer: true,
          })
        : null;
    const wrappedCommand = useRemoteOpCancellation
      ? null
      : cancellableShellCommand(commandText, markerPath);
    // A carry with only profile variables matches just this exact dispatch,
    // never a helper command run in the same call.
    const secretCarry = bindSecretCarryToDispatch(
      secret?.carry ?? null,
      wrappedCommand ?? commandText,
    );
    // A remote operation waits in the provider for its own yield, so it is
    // sent the effective wait: the larger of the requested wait and the
    // 60-second finish floor for a non-TTY foreground call, otherwise the
    // requested wait; requests are capped at 4 minutes.
    // Connected Machines cap it at the floor and end it early for a Steer
    // (yieldExecCommand).
    const remoteYieldMs = parsed.yield_time_ms === execWait.waitMs ? null : execWait.waitMs;
    const cancellableInput = useRemoteOpCancellation
      ? commandText === parsed.cmd && !backgroundArgumentPresent && remoteYieldMs === null
        ? input
        : JSON.stringify({
            ...parsed,
            cmd: commandText,
            ...(remoteYieldMs === null ? {} : { yield_time_ms: remoteYieldMs }),
          })
      : JSON.stringify({
          ...parsed,
          cmd: wrappedCommand,
          // Preserve an explicit pipe-mode request. When tty is omitted,
          // retain the historical PTY default and Ctrl-C fast path. Every
          // mode keeps the process marker plus TERM/KILL escalation, and
          // the short yield exposes the provider session promptly.
          tty: interactive,
          yield_time_ms: cappedYield(parsed.yield_time_ms, TURN_PROVIDER_YIELD_SLICE_MS),
        });
    const pendingStart = useRemoteOpCancellation
      ? null
      : this.registerPendingShellStart({
          markerPath,
          token,
          runContext,
          execInvoke: tool.invoke,
          session: cancellationSession ?? null,
          cancelProviderStart: cancellationSession?.cancelPendingExecCommand
            ? cancellationSession.cancelPendingExecCommand.bind(cancellationSession)
            : null,
        });
    const startedAt = performance.now();
    let output: Awaited<ReturnType<FunctionToolInvoke>>;
    try {
      output = await this.untilRemoteCustody(
        remoteExec,
        runWithSecretCarry(secretCarry, () =>
          runWithToolCallCorrelation(
            correlationId,
            async () =>
              await withPendingCommandSupervision(pendingStart?.supervision, () =>
                tool.invoke(runContext, cancellableInput, details),
              ),
            {
              onDurableOpIdMinted: (opId) => remoteExec?.noteMinted(opId),
              onDurableOpOwnershipTransferStarted: (opId) =>
                remoteExec?.startOwnershipTransfer(opId),
              onDurableOpOwnershipTransferFailed: (opId) => remoteExec?.failOwnershipTransfer(opId),
              onDurableOpOwnershipTransferred: (opId) =>
                remoteExec?.releaseCancellationAuthority(opId),
              onRemoteOperationNotDispatched: (opId) => remoteExec?.settleNotDispatched(opId),
              onRemoteOperationTransportSelected: (transport) =>
                remoteExec?.bindTransport(transport),
            },
          ),
        ),
      );
    } catch (error) {
      remoteExec?.settleIfNeverMinted();
      if (isSecretReferenceError(error)) {
        // Delivery-time refusal (e.g. cmd.exe on a machine), before dispatch.
        pendingStart?.settle();
        return error.toModelOutput();
      }
      const retainedProcess =
        !useRemoteOpCancellation && error instanceof RoutingMutationOutcomeUnknownError
          ? error.retainedProcess
          : null;
      const processSession =
        retainedProcess === null
          ? null
          : retainedProcessSession(cancellationSession, retainedProcess.providerSessionId);
      if (retainedProcess && processSession) {
        // The provider output remains rejected. DB promotion may be
        // durable already or pending after an ambiguous persistence
        // failure; the exact routing session owns that distinction and
        // retries promotion before any process control. Preserve only
        // its safe locator so turn finalization can drain it, and never
        // invoke a helper through the mutable current route.
        this.shellSessions.set(retainedProcess.providerSessionId, {
          sessionId: retainedProcess.providerSessionId,
          command: parsed.cmd,
          markerPath,
          token,
          interactive,
          runContext,
          execInvoke: tool.invoke,
          writeInvoke: this.rawWriteInvoke,
          processSession,
          typedHandleLoss: hasTypedExecHandleLoss(
            cancellationSession,
            retainedProcess.providerSessionId,
          ),
          identity: null,
          identityValidated: false,
          cancellation: null,
        });
        pendingStart?.settle(retainedProcess.providerSessionId);
      }
      pendingStart?.settle();
      if (remoteExec && !remoteExec.settled) {
        const observed = await remoteExec.observe();
        if (observed?.status === "completed") {
          if (this.cancelled) throw cancellationError(this.reason);
          if (observed.failure) throw observed.failure;
          output = observed.result;
        } else if (this.cancelled) {
          throw cancellationError(this.reason);
        } else if (error instanceof RoutingMutationOutcomeUnknownError) {
          return renderRoutingMutationOutcomeUnknownToolResult(error);
        } else {
          throw error;
        }
      } else if (error instanceof RoutingMutationOutcomeUnknownError) {
        return renderRoutingMutationOutcomeUnknownToolResult(error);
      } else {
        throw error;
      }
    }
    remoteExec?.settleIfNeverMinted();
    if (typeof output !== "string") {
      if (remoteExec && !remoteExec.ownershipTransferred) {
        const terminal = nativeCommandResult(output).exitCode !== null;
        if (terminal) remoteExec.settle();
        if (terminal && this.cancelled) throw cancellationError(this.reason);
      }
      pendingStart?.settle();
      return output;
    }
    if (remoteExec && !remoteExec.ownershipTransferred) {
      const terminal = nativeCommandResult(output).exitCode !== null;
      if (terminal) remoteExec.settle();
      if (terminal && this.cancelled) throw cancellationError(this.reason);
    }
    const sessionId = parseExecBannerSessionId(output);
    if (sessionId !== null) {
      const state: ActiveShellSession = {
        sessionId,
        command: parsed.cmd,
        markerPath: useRemoteOpCancellation ? null : markerPath,
        token: useRemoteOpCancellation ? null : token,
        interactive,
        runContext,
        execInvoke: tool.invoke,
        writeInvoke: this.rawWriteInvoke,
        processSession: retainedProcessSession(cancellationSession, sessionId),
        typedHandleLoss: hasTypedExecHandleLoss(cancellationSession, sessionId),
        identity: null,
        identityValidated: false,
        cancellation: null,
      };
      // Provider retention preserves the physical process but does not
      // transfer it to the session. Keep it turn-owned and cancellable
      // throughout eager waiting; successful adoption removes it below
      // immediately before the running receipt is returned.
      this.shellSessions.set(sessionId, state);
      pendingStart?.settle(sessionId);
      // A provider-specific numeric session is not an op-stream
      // terminal result. Transfer its cancellation fence to the
      // already-registered shell-session proof path instead.
      remoteExec?.settle();
      return await this.awaitModelFacingShellResult({
        state,
        initialOutput: output,
        startedAt,
        ...execWait,
        maxOutputTokens:
          typeof parsed.max_output_tokens === "number" ? parsed.max_output_tokens : 20_000,
      });
    }
    pendingStart?.settle();
    return output;
  }

  private wrapFunctionTool(
    tool: FunctionTool,
    cancellationSession?: CommandCancellationSession,
  ): FunctionTool {
    if (tool.name === "exec_command") {
      return {
        ...tool,
        invoke: (runContext, input, details) =>
          this.track(async () => {
            // Credential profile notes (variables skipped and why) end the
            // command's result; they never change what was run or recorded.
            let profileNotes: string[] | undefined;
            const output = await this.invokeExecCommand(
              tool,
              cancellationSession,
              runContext,
              input,
              details,
              (notes) => {
                profileNotes = notes;
              },
            );
            return withCredentialProfileNotes(output, profileNotes);
          }),
      };
    }

    if (tool.name === "write_stdin") {
      return {
        ...tool,
        invoke: (runContext, input, details) =>
          this.track(async () => {
            const startedAt = performance.now();
            const parsed = parsedObject(input);
            const sessionId =
              parsed &&
              typeof parsed.session_id === "number" &&
              Number.isSafeInteger(parsed.session_id)
                ? parsed.session_id
                : null;
            let secretStdin: Awaited<ReturnType<typeof prepareSecretStdin>> = null;
            if (typeof parsed?.chars === "string") {
              try {
                secretStdin = await prepareSecretStdin(parsed.chars, {
                  resolver: this.secretResolver,
                  use: {
                    surface: "stdin",
                    toolName: "write_stdin",
                    ...(details?.toolCall?.callId ? { sourceCallId: details.toolCall.callId } : {}),
                  },
                });
              } catch (error) {
                if (isSecretReferenceError(error)) return error.toModelOutput();
                throw error;
              }
              await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
              if (secretStdin) parsed.chars = secretStdin.text;
            }
            const cappedInput = parsed
              ? JSON.stringify({
                  ...parsed,
                  yield_time_ms: cappedYield(parsed.yield_time_ms, TURN_PROVIDER_YIELD_SLICE_MS),
                })
              : input;
            if (sessionId !== null) {
              // A command an earlier turn left running is session-owned. Bind
              // it before choosing a path so this turn never claims it as its
              // own shell and stops it at finalization.
              try {
                await cancellationSession?.attachSessionProcess?.(sessionId);
              } catch (error) {
                return renderDirectToolFault(error, sessionId);
              }
            }
            const directProcessSession =
              sessionId === null ? null : retainedProcessSession(cancellationSession, sessionId);
            const typedHandleLoss =
              sessionId !== null &&
              (hasTypedExecHandleLoss(cancellationSession, sessionId) ||
                this.shellSessions.get(sessionId)?.typedHandleLoss === true);
            let output: Awaited<ReturnType<FunctionToolInvoke>>;
            let initialObservationFailure: ProviderCommandObservationUnavailableError | undefined;
            if (sessionId !== null && directProcessSession?.writeStdinForProcessMutation) {
              // This bypasses the SDK-built tool, whose default errorFunction
              // renders any thrown execute() failure as the tool's string
              // result. Keep that contract here: a workspace-mutation admission
              // fence (lease rotation/epoch), an outcome-unknown settlement, or
              // a provider fault on the retained PTY must reach the model as a
              // tool error string, never escape as a ToolCallError that fails
              // the whole turn.
              try {
                output = await runWithSecretCarry(secretStdin?.carry ?? null, () =>
                  directProcessSession.writeStdinForProcessMutation!({
                    sessionId,
                    ...(typeof parsed?.chars === "string" ? { chars: parsed.chars } : {}),
                    yieldTimeMs: cappedYield(parsed?.yield_time_ms, TURN_PROVIDER_YIELD_SLICE_MS),
                    ...(typeof parsed?.max_output_tokens === "number"
                      ? { maxOutputTokens: parsed.max_output_tokens }
                      : {}),
                  }),
                );
              } catch (error) {
                if (!(error instanceof ProviderCommandObservationUnavailableError))
                  return renderDirectToolFault(error, sessionId);
                // The mutation already happened once; only its ensuing read
                // was unavailable. Continue with empty-input reads, never input.
                initialObservationFailure = error;
                output = "";
              }
            } else {
              output = await runWithSecretCarry(secretStdin?.carry ?? null, () =>
                tool.invoke(runContext, cappedInput, details),
              );
            }
            if (sessionId !== null && typeof output === "string") {
              if (!typedHandleLoss && isExecSessionLostBanner(output, sessionId)) {
                // Legacy adapters may report a missing handle as a banner.
                // Guarded adapters throw instead; their command output must
                // never be reinterpreted as process-loss proof.
                this.shellSessions.delete(sessionId);
              } else if (parseExecBannerSessionId(output) === sessionId) {
                if (
                  directProcessSession?.hasRetainedProcess?.(sessionId) !== true &&
                  !this.shellSessions.has(sessionId)
                ) {
                  this.shellSessions.set(sessionId, {
                    sessionId,
                    markerPath: null,
                    token: null,
                    interactive: true,
                    runContext,
                    execInvoke: this.rawExecInvoke ?? tool.invoke,
                    writeInvoke: tool.invoke,
                    processSession: directProcessSession,
                    typedHandleLoss,
                    identity: null,
                    identityValidated: false,
                    cancellation: null,
                  });
                }
              } else if (parseExecBannerExitCode(output) !== null) {
                this.shellSessions.delete(sessionId);
              }
            }
            // A read of an adopted command does not reacquire cancellation
            // ownership. Keep only a temporary eager-read context, outside the
            // turn's drain registry.
            const state =
              sessionId === null
                ? null
                : (this.shellSessions.get(sessionId) ??
                  (directProcessSession
                    ? {
                        sessionId,
                        markerPath: null,
                        token: null,
                        interactive: true,
                        runContext,
                        execInvoke: this.rawExecInvoke ?? tool.invoke,
                        writeInvoke: tool.invoke,
                        processSession: directProcessSession,
                        typedHandleLoss,
                        identity: null,
                        identityValidated: false,
                        cancellation: null,
                      }
                    : null));
            return state && typeof output === "string"
              ? await this.awaitModelFacingShellResult({
                  state,
                  initialOutput: output,
                  ...(initialObservationFailure ? { initialObservationFailure } : {}),
                  startedAt,
                  ...foregroundWait(parsed?.yield_time_ms),
                  maxOutputTokens:
                    typeof parsed?.max_output_tokens === "number"
                      ? parsed.max_output_tokens
                      : 20_000,
                })
              : output;
          }),
      };
    }

    if (tool.name === "apply_patch" || tool.name === "view_image") {
      const writeFiles = secretFilesWriter(cancellationSession);
      return {
        ...tool,
        invoke: (runContext, input, details) =>
          this.track(async () => {
            let resolvedInput: string | null;
            try {
              resolvedInput = await this.resolveSecretToolInput(
                tool.name,
                input,
                writeFiles,
                details?.toolCall?.callId,
              );
            } catch (error) {
              if (isSecretReferenceError(error)) return error.toModelOutput();
              throw error;
            }
            await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
            return await tool.invoke(runContext, resolvedInput ?? input, details);
          }),
      };
    }

    return {
      ...tool,
      invoke: (runContext, input, details) =>
        this.track(async () => await tool.invoke(runContext, input, details)),
    };
  }

  /**
   * Resolve references in a function `apply_patch` patch (content lines, not
   * paths) or a `view_image` path (`secretfile` only). The model's arguments
   * stay unchanged everywhere above this call. Returns null when unchanged.
   */
  private async resolveSecretToolInput(
    toolName: string,
    input: string,
    writeFiles: SecretFilesWriter | null,
    sourceCallId: string | undefined,
  ): Promise<string | null> {
    if (!this.secretResolver?.enabled || !input.includes("{{secret")) return null;
    const use = {
      surface: toolName === "view_image" ? ("view_image" as const) : ("file_write" as const),
      toolName,
      ...(sourceCallId ? { sourceCallId } : {}),
    };
    const parsed = parsedObject(input);
    if (toolName === "view_image") {
      if (!parsed || typeof parsed.path !== "string") return null;
      const path = await resolveSecretImagePath(parsed.path, {
        resolver: this.secretResolver,
        use,
        writeFiles,
      });
      return path === null ? null : JSON.stringify({ ...parsed, path });
    }
    if (parsed && typeof parsed.patch === "string") {
      const patch = await resolveSecretPatchText(parsed.patch, {
        resolver: this.secretResolver,
        use,
        headers: true,
        writeFiles,
      });
      return patch === null ? null : JSON.stringify({ ...parsed, patch });
    }
    if (!parsed && input.trimStart().startsWith("*** Begin Patch")) {
      return await resolveSecretPatchText(input, {
        resolver: this.secretResolver,
        use,
        headers: true,
        writeFiles,
      });
    }
    return null;
  }

  private async awaitModelFacingShellResult(input: {
    state: ActiveShellSession;
    initialOutput: string;
    initialObservationFailure?: ProviderCommandObservationUnavailableError;
    startedAt: number;
    waitMs: number;
    /**
     * After this much of the wait, return once output produced
     * during this call has gone quiet (see CUT_POLLING_OUTPUT_QUIET_MS).
     */
    quietReturnAfterMs?: number;
    maxOutputTokens: number;
  }): Promise<string> {
    const { state, startedAt, waitMs, quietReturnAfterMs, maxOutputTokens } = input;
    const canAdoptInBackground =
      state.processSession?.canAdoptRetainedProcessAsBackgroundCommand?.(state.sessionId) ?? true;
    if (!state.typedHandleLoss && isExecSessionLostBanner(input.initialOutput, state.sessionId)) {
      this.shellSessions.delete(state.sessionId);
      return input.initialOutput;
    }
    const initialExitCode = parseExecBannerExitCode(input.initialOutput);
    if (initialExitCode !== null) {
      this.shellSessions.delete(state.sessionId);
      return input.initialOutput;
    }
    if (
      !input.initialObservationFailure &&
      parseExecBannerSessionId(input.initialOutput) !== state.sessionId
    ) {
      return input.initialOutput;
    }

    let output = appendBoundedOutput("", execOutput(input.initialOutput), maxOutputTokens);
    let lastOutputAt: number | null = output ? performance.now() : null;
    let observationFailure: ProviderCommandObservationUnavailableError | null =
      input.initialObservationFailure ?? null;
    let steerSeenAt: number | null = null;
    for (;;) {
      if (observationFailure?.readRetryAllowed === false) break;
      // Check cancellation before any return-control exit, so a Pause/Steer
      // that lands between slices never lets the command be adopted below.
      if (this.cancelled) throw cancellationError(this.reason);
      if (performance.now() - startedAt >= waitMs) break;
      // A Steer is waiting: return control as if the window had ended. The
      // process keeps running as a session background command; a turn-scoped
      // one first gets a short grace to finish (TURN_SCOPED_STEER_GRACE_MS).
      if (this.foregroundWaitYield) {
        if (canAdoptInBackground) break;
        steerSeenAt ??= performance.now();
        if (performance.now() - steerSeenAt >= TURN_SCOPED_STEER_GRACE_MS) break;
      }
      if (quietReturnAfterMs !== undefined && lastOutputAt !== null) {
        const now = performance.now();
        const quietMs = now - lastOutputAt;
        if (quietMs >= CUT_POLLING_PROMPT_QUIET_MS && looksLikeInputPrompt(output)) break;
        if (now - startedAt >= quietReturnAfterMs && quietMs >= CUT_POLLING_OUTPUT_QUIET_MS) break;
      }
      if (
        !state.writeInvoke &&
        !state.processSession?.writeStdinForProcessRead &&
        !state.processSession?.writeStdinForProcessControl
      ) {
        throw new Error(
          "The retained command cannot be observed for its requested foreground wait",
        );
      }
      const remainingMs = waitMs - (performance.now() - startedAt);
      if (remainingMs <= 0) break;
      const yieldTimeMs = Math.min(TURN_PROVIDER_YIELD_SLICE_MS, Math.ceil(remainingMs));
      // A failed read is neither terminal proof nor permission to shorten the
      // requested wait and adopt early. Keep the exact turn-owned registration
      // for cancellation; never replay the already-started command.
      const read =
        state.processSession?.writeStdinForProcessRead ??
        state.processSession?.writeStdinForProcessControl;
      const readStartedAt = performance.now();
      let next: unknown;
      try {
        next = read
          ? await read.call(state.processSession, {
              sessionId: state.sessionId,
              chars: "",
              yieldTimeMs,
              maxOutputTokens,
              signal: this.observationCancellation.signal,
            })
          : await state.writeInvoke!(
              state.runContext,
              JSON.stringify({
                session_id: state.sessionId,
                chars: "",
                yield_time_ms: yieldTimeMs,
                max_output_tokens: maxOutputTokens,
              }),
              undefined,
            );
      } catch (error) {
        if (this.cancelled) throw cancellationError(this.reason);
        if (!(error instanceof ProviderCommandObservationUnavailableError)) throw error;
        // No terminal proof and no early adoption: spend only the original
        // foreground wait while preserving the exact turn-owned registration.
        observationFailure = error;
        if (!error.readRetryAllowed) break;
        await this.pause(
          Math.min(SHELL_POLL_MS, Math.max(0, waitMs - (performance.now() - startedAt))),
        );
        continue;
      }
      observationFailure = null;
      if (this.cancelled) throw cancellationError(this.reason);
      if (typeof next !== "string")
        throw new Error("Retained command read returned no provider status");
      if (!state.typedHandleLoss && isExecSessionLostBanner(next, state.sessionId)) {
        this.shellSessions.delete(state.sessionId);
        return next;
      }
      const nextOutput = execOutput(next);
      if (nextOutput) {
        output = appendBoundedOutput(output, nextOutput, maxOutputTokens);
        lastOutputAt = performance.now();
      }
      const exitCode = parseExecBannerExitCode(next);
      if (exitCode !== null) {
        this.shellSessions.delete(state.sessionId);
        return completedCommandBanner(exitCode, output);
      }
      if (parseExecBannerSessionId(next) !== state.sessionId) {
        throw new Error("Retained command read returned no matching provider status");
      }

      // A conforming provider blocks for the requested slice and returns as
      // soon as the command exits, so read again after one timer tick: a
      // longer pause is time in which an exit goes unseen. The tick still lets
      // a Pause or Steer that landed during the read run before the next
      // cancellation check. Pause for the full interval only when the read
      // came back well before its slice (an adapter that returns a running
      // receipt immediately, or a command that keeps printing), so a
      // non-blocking adapter still cannot hot-loop against the provider.
      const readBlocked = performance.now() - readStartedAt >= yieldTimeMs / 2;
      await this.pause(readBlocked ? 0 : Math.min(SHELL_POLL_MS, Math.max(0, remainingMs)));
    }
    if (this.cancelled) throw cancellationError(this.reason);
    if (canAdoptInBackground && state.processSession?.adoptRetainedProcessAsBackgroundCommand) {
      // Returning an unknown observation is still a return-control boundary,
      // just like a running receipt. Commit the same session ownership before
      // exposing its UUID; otherwise command_read cannot find it and the turn
      // finalizer waits forever for proof the observer cannot obtain. Adoption
      // retains the process holder/admission and does NOT prove physical exit.
      const processGroupMarker = adoptableProcessGroupMarker(state.markerPath);
      await state.processSession.adoptRetainedProcessAsBackgroundCommand(
        state.sessionId,
        state.command,
        processGroupMarker,
      );
      this.shellSessions.delete(state.sessionId);
    }
    if (observationFailure) {
      const commandId = state.processSession?.retainedProcessIdentity?.(state.sessionId)?.id;
      return `${renderDirectToolFault(observationFailure, state.sessionId)}${commandId ? `\nCommand ID: ${commandId}` : ""}\nOutput:\n${output}`;
    }
    if (!canAdoptInBackground) {
      // A handle held only in this worker's memory (no in-sandbox supervisor)
      // cannot be controlled after the turn. Keep the shell registered with
      // the turn fence: finalization must stop and settle it. Returning
      // control is not durable background-command adoption.
      return `${runningCommandBanner(state.sessionId, output)}\nThis process is turn-scoped; it will stop when this turn ends or is interrupted.\n`;
    }
    return runningCommandBanner(
      state.sessionId,
      output,
      state.processSession?.retainedProcessIdentity?.(state.sessionId)?.id,
    );
  }

  private wrapApplyPatchTool(
    tool: ApplyPatchTool,
    cancellationSession?: CommandCancellationSession,
  ): ApplyPatchTool {
    const editor = tool.editor;
    const writeFiles = secretFilesWriter(cancellationSession);
    // Hosted apply_patch: resolve references in each operation's diff (content
    // only; the path is never resolved). The model's call keeps references.
    const resolveDiff = async (operation: unknown): Promise<unknown> => {
      const diff = (operation as { diff?: unknown } | null)?.diff;
      if (typeof diff !== "string") return operation;
      const resolved = await resolveSecretPatchText(diff, {
        resolver: this.secretResolver,
        use: { surface: "file_write", toolName: "apply_patch" },
        headers: false,
        writeFiles,
      });
      await this.leakGuard?.flush(secretLedgerWriter(cancellationSession));
      return resolved === null ? operation : { ...(operation as object), diff: resolved };
    };
    // The SDK gives the editor only `{ runContext }`; the run's tool-end hook
    // takes this scope for the apply_patch call.
    const timed = <T>(context: unknown, operation: () => Promise<T>): Promise<T> =>
      runApplyPatchWithSandboxTiming(
        (context as { runContext?: unknown } | null | undefined)?.runContext,
        operation,
      );
    const wrappedEditor: ApplyPatchEditor = {
      createFile: (operation, context) =>
        timed(context, () =>
          this.track(async () => await editor.createFile(await resolveDiff(operation), context)),
        ),
      updateFile: (operation, context) =>
        timed(context, () =>
          this.track(async () => await editor.updateFile(await resolveDiff(operation), context)),
        ),
      deleteFile: (operation, context) =>
        timed(context, () => this.track(async () => await editor.deleteFile(operation, context))),
    };
    return { ...tool, editor: wrappedEditor };
  }

  private wrapComputerTool(tool: ComputerTool): ComputerTool {
    const computer = tool.computer;
    if (typeof computer === "function") {
      const createComputer = computer as (...args: unknown[]) => object | Promise<object>;
      return {
        ...tool,
        computer: async (...args: unknown[]) =>
          wrapComputer(await this.track(async () => await createComputer(...args)), (operation) =>
            this.track(operation),
          ),
      };
    }
    if (computer && typeof computer === "object" && "create" in computer) {
      const provider = computer as Record<string, unknown>;
      if (typeof provider.create !== "function") return tool;
      const createComputer = provider.create as (...args: unknown[]) => object | Promise<object>;
      return {
        ...tool,
        computer: {
          ...provider,
          create: async (...args: unknown[]) =>
            wrapComputer(await this.track(async () => await createComputer(...args)), (operation) =>
              this.track(operation),
            ),
        },
      };
    }
    if (!computer || typeof computer !== "object") return tool;
    return {
      ...tool,
      computer: wrapComputer(computer, (operation) => this.track(operation)),
    };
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

export function createTurnToolCancellationController(
  signal?: AbortSignal,
  options: TurnToolCancellationControllerOptions = {},
): TurnToolCancellationController {
  return new TurnToolCancellationControllerImpl(signal, options);
}

/** Wrap a capability instance without depending on SDK-private subclasses. */
export function wrapCapabilityToolsForTurnCancellation(
  capability: { tools(): unknown[]; _session?: CommandCancellationSession },
  controller: TurnToolCancellationController,
): void {
  const originalTools = capability.tools;
  capability.tools = function () {
    return controller.wrapTools(originalTools.call(this), this._session);
  };
}
