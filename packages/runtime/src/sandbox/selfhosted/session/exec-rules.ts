import {
  ErrorCode,
  type ExecResponse,
  OpLostReason,
  OpState,
  type OpStatus,
  StreamKind,
} from "@opengeni/agent-proto";
import { SelfhostedControlError, execDeadlineHint } from "../control-rpc";
import { selfhostedFaultClass } from "../fault-rendering";
import { isOpTombstone } from "../op-stream/errors";
import type { OpStreamBoundedOutput } from "../op-stream/types";
import type { OpStreamUnavailableError } from "../op-transport";
import { decoder } from "./constants";
import type { SelfhostedExecResult } from "./types";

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
export function explicitShellArgv(shell: string, command: string, login: boolean): string[] {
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

export function isZeroFrameTerminalOperation(status: OpStatus, opId: string): boolean {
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

export function execResultToChannelA(
  res: ExecResponse,
  execDeadlineMs: number,
  boundedOutput?: OpStreamBoundedOutput,
): SelfhostedExecResult {
  const stdout = decoder.decode(res.stdout);
  let stderr = decoder.decode(res.stderr);
  if (res.timedOut && execDeadlineMs > 0) {
    // The agent killed the child at the exec deadline. Surface an actionable hint
    // on STDERR ONLY — stdout is left byte-exact because the structural Channel-A
    // surface parses command stdout (find/stat/git listings); a hint injected there
    // would corrupt those parsers.
    const hint = execDeadlineHint(Math.round(execDeadlineMs / 1000));
    if (boundedOutput) {
      if (boundedOutput.stderr.length > 0) boundedOutput.stderr.append("\n");
      boundedOutput.stderr.append(hint);
    } else {
      stderr = stderr ? `${stderr}\n${hint}` : hint;
    }
  }
  return {
    output: stdout,
    stdout,
    stderr,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    ...(res.backgroundChildrenStopped ? { backgroundChildrenStopped: true } : {}),
    ...(boundedOutput ? { boundedOutput } : {}),
  };
}

/** The same refusal the runner's tombstone gives (`OpTombstonedError`), for a
 *  command cancelled before any agent was sent its start: the agent the
 *  cancel reached may not be the one it would have started on. */
export function commandCancelledBeforeStart(): SelfhostedControlError {
  return new SelfhostedControlError({
    message: "The command was cancelled before the machine admitted it.",
    code: ErrorCode.ERROR_CODE_TIMEOUT,
    reason: null,
    retryable: false,
    detail: { cancelled: "true" },
  });
}

/** `work`, unless the command is stopped first. */
export async function untilStopped<T>(work: Promise<T>, stopped: AbortSignal): Promise<T> {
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

/** An internal job (a workspace file transfer) needs durable custody to start:
 * it is never run as an exec its request waits on to the end. */
export function internalJobCustodyUnavailable(): SelfhostedControlError {
  return new SelfhostedControlError({
    message:
      "This request cannot keep a file transfer running on this machine after it returns, so the transfer was not started.",
    code: ErrorCode.ERROR_CODE_UNSUPPORTED,
    reason: null,
    retryable: false,
  });
}

export function execRequiresOpStream(cause?: OpStreamUnavailableError): SelfhostedControlError {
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

/** A command's failure before its start was sent anywhere (its admission
 *  timed out waiting for the box's agent, its deadline passed): it says the
 *  command never reached the machine. Stop keeps the runner's tombstone
 *  shape, which does not. */
export function neverSentBeforeDispatch(error: unknown): unknown {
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
export function withDetail(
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
export const SELFHOSTED_EXEC_READMISSIONS_MAX = 2;

/** The op stream reports a start that provably reached no agent before the
 *  connection it was admitted to was replaced (every later failure of an op
 *  that may exist is a lost or unknown outcome instead): it never ran. */
export function startReachedNoReplacedAgent(error: unknown): error is SelfhostedControlError {
  return error instanceof SelfhostedControlError && error.connectionReplaced && error.neverSent;
}

/** Before an exec is dispatched, nothing of it runs: its preparation ends
 * with `expired()` once the exec's absolute deadline (0: none) has passed. */
export async function beforeExecDeadline<T>(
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
export function machineStoppedAnswering(error: SelfhostedControlError): boolean {
  const faultClass = selfhostedFaultClass(error);
  return faultClass === "offline" || faultClass === "reconnecting" || faultClass === "draining";
}

export function randomNonce(): string {
  // 2^53-safe random integer as a decimal string.
  return String(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));
}

export function kindToProtocol(kind: StreamKind | undefined): string {
  switch (kind) {
    case StreamKind.STREAM_KIND_PTY:
      return "pty";
    case StreamKind.STREAM_KIND_DESKTOP:
      return "vnc";
    default:
      return "raw";
  }
}
