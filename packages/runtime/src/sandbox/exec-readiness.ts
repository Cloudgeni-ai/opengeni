import { sandboxCommandExitCode, sandboxCommandStillRunning } from "./command-result";
import type { EstablishedSandboxSession } from "./established-session";
import { parseExecBannerSessionId } from "./exec-banner";
import { ModalExecReadinessProbeLostError } from "./providers/modal-command-control";

export class SandboxExecReadinessError extends Error {
  readonly name = "SandboxExecReadinessError";

  constructor(
    public readonly backend: string,
    /** `exec_probe_lost`: the provider no longer tracks the exact readiness
     * probe exec (Modal router FAILED_PRECONDITION "exec not found"). The box
     * has not proved command readiness; it is not probe replay authority. */
    public readonly code:
      | "exec_probe_unavailable"
      | "exec_probe_timeout"
      | "exec_probe_failed"
      | "exec_probe_lost",
    public readonly timeoutMs: number,
    public readonly exitCode: number | null = null,
    public readonly instanceId: string | null = null,
    options?: { cause?: unknown },
  ) {
    const target = instanceId ? `${backend} sandbox ${instanceId}` : `${backend} sandbox`;
    super(
      code === "exec_probe_timeout"
        ? `${target} timed out waiting for command readiness after ${timeoutMs}ms`
        : code === "exec_probe_unavailable"
          ? `${target} session does not expose an exec readiness probe`
          : code === "exec_probe_lost"
            ? `${target} lost its command-readiness probe: the provider no longer tracks the probe command`
            : exitCode === null
              ? `${target} exec readiness probe did not return a command exit code`
              : `${target} exec readiness probe failed with exit code ${exitCode}`,
      options && "cause" in options ? { cause: options.cause } : undefined,
    );
  }
}

/** A fresh-box readiness probe whose exact exec the provider lost. */
export function isSandboxExecReadinessProbeLostError(
  error: unknown,
): error is SandboxExecReadinessError & { code: "exec_probe_lost" } {
  return error instanceof SandboxExecReadinessError && error.code === "exec_probe_lost";
}

/** A remote provider may return a sandbox handle before its command router
 * accepts exec. Allow cold restores to absorb provider tail latency without
 * publishing the lease warm before command execution is possible. */
export const MODAL_EXEC_READINESS_TIMEOUT_MS = 60_000;

function sandboxExecProbeSessionId(result: unknown): number | null {
  if (typeof result === "string") return parseExecBannerSessionId(result);
  if (!result || typeof result !== "object") return null;
  const candidate = result as { sessionId?: unknown; session_id?: unknown };
  for (const value of [candidate.sessionId, candidate.session_id]) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}

/** A provider handle is not workspace readiness. Providers with asynchronous
 * startup must pass this bounded command probe before a caller publishes the
 * lease warm/ready. */
export async function verifySandboxExecReadiness(
  established: EstablishedSandboxSession,
  timeoutMs = MODAL_EXEC_READINESS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (established.backendId !== "modal") return;
  const session = established.session as {
    verifyExecReadiness?: (signal: AbortSignal) => Promise<number>;
    exec?: (args: {
      cmd: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }) => Promise<unknown>;
    execCommand?: (args: {
      cmd: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }) => Promise<unknown>;
    writeStdin?: (args: {
      sessionId: number;
      chars?: string;
      yieldTimeMs?: number;
      maxOutputTokens?: number;
    }) => Promise<unknown>;
  };
  const run = session.exec ?? session.execCommand;
  const nativeModalProbe =
    established.backendId === "modal" ? session.verifyExecReadiness : undefined;
  if (!run && !nativeModalProbe) {
    throw new SandboxExecReadinessError(
      established.backendId,
      "exec_probe_unavailable",
      timeoutMs,
      null,
      established.instanceId,
    );
  }
  const timeoutError = () =>
    new SandboxExecReadinessError(
      established.backendId,
      "exec_probe_timeout",
      timeoutMs,
      null,
      established.instanceId,
    );
  const deadline = Date.now() + timeoutMs;
  const withinDeadline = async <T>(operation: () => Promise<T>): Promise<T> => {
    signal?.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw timeoutError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        timer = setTimeout(() => reject(timeoutError()), remainingMs);
        if (timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
      });
      const result = await Promise.race([operation(), interrupted]);
      signal?.throwIfAborted();
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
  };
  if (nativeModalProbe) {
    const cancellation = new AbortController();
    const abort = () => cancellation.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      let exitCode: number;
      try {
        exitCode = await withinDeadline(() => nativeModalProbe.call(session, cancellation.signal));
      } catch (error) {
        if (!(error instanceof ModalExecReadinessProbeLostError)) throw error;
        throw new SandboxExecReadinessError(
          established.backendId,
          "exec_probe_lost",
          timeoutMs,
          null,
          established.instanceId,
          { cause: error },
        );
      }
      if (exitCode !== 0)
        throw new SandboxExecReadinessError(
          established.backendId,
          "exec_probe_failed",
          timeoutMs,
          exitCode,
          established.instanceId,
        );
      return;
    } finally {
      signal?.removeEventListener("abort", abort);
      cancellation.abort(new Error("Sandbox readiness observation finished"));
    }
  }
  const execProbe = () =>
    withinDeadline(() =>
      run!.call(session, {
        cmd: "true",
        yieldTimeMs: Math.min(1_000, Math.max(1, deadline - Date.now())),
        maxOutputTokens: 1_000,
      }),
    );

  let result = await execProbe();
  while (true) {
    const exitCode = sandboxCommandExitCode(result);
    if (exitCode !== null) {
      if (exitCode === 0) return;
      throw new SandboxExecReadinessError(
        established.backendId,
        "exec_probe_failed",
        timeoutMs,
        exitCode,
        established.instanceId,
      );
    }

    const sessionId = sandboxCommandStillRunning(result) ? sandboxExecProbeSessionId(result) : null;
    const writeStdin = session.writeStdin;
    if (sessionId !== null && writeStdin) {
      result = await withinDeadline(() =>
        writeStdin.call(session, {
          sessionId,
          chars: "",
          yieldTimeMs: Math.min(1_000, Math.max(1, deadline - Date.now())),
          maxOutputTokens: 1_000,
        }),
      );
      continue;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw timeoutError();
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remainingMs)));
    result = await execProbe();
  }
}
