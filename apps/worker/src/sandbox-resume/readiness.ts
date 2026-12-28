import { errorMessage } from "@opengeni/contracts/values";
import { SandboxLeaseSupersededError } from "@opengeni/db";
import {
  type EstablishedSandboxSession,
  MODAL_EXEC_READINESS_TIMEOUT_MS,
  type RuntimeMetricsHooks,
  SandboxExecReadinessError,
  type SandboxReadinessReplacementOutcome,
  isProviderSandboxNotFoundError,
  terminateUnpublishedSandboxSession,
  verifySandboxExecReadiness,
} from "@opengeni/runtime";
import { safeSnapshotError } from "../sandbox-snapshot-diagnostics";

/**
 * Structural ownership of the provider boundary that failed while establishing
 * a logical sandbox provision. Object errors retain their identity and receive
 * an out-of-band stage; primitive thrown values use a typed wrapper. In both
 * cases the source diagnostic is unchanged and the stage is never guessed from
 * prose.
 */
export type SandboxProvisionFailureStage = "create" | "resume" | "archive_recovery";

export class SandboxProvisionStageError extends Error {
  readonly name = "SandboxProvisionStageError";

  constructor(
    public readonly stage: SandboxProvisionFailureStage,
    public readonly source: unknown,
  ) {
    super(errorMessage(source), { cause: source });
  }
}

const sandboxProvisionFailureStages = new WeakMap<object, SandboxProvisionFailureStage>();

export function sandboxProvisionFailureStage(error: unknown): SandboxProvisionFailureStage | null {
  if (!error || typeof error !== "object") return null;
  return (
    sandboxProvisionFailureStages.get(error) ??
    (error instanceof SandboxProvisionStageError ? error.stage : null)
  );
}

export function sandboxProvisionStageError(
  stage: SandboxProvisionFailureStage,
  error: unknown,
): unknown {
  if (error && typeof error === "object") {
    sandboxProvisionFailureStages.set(error, stage);
    return error;
  }
  return new SandboxProvisionStageError(stage, error);
}

export abstract class SandboxWarmingTimeoutError extends Error {
  abstract readonly code: "sandbox_exec_readiness_timeout" | "sandbox_sibling_warming_timeout";

  protected constructor(
    public readonly backend: string,
    public readonly timeoutMs: number,
    public readonly stage: "exec_readiness" | "sibling_warming",
    public readonly sandboxGroupId: string | null,
    public readonly instanceId: string | null,
  ) {
    const timeoutSeconds = Math.ceil(timeoutMs / 1000);
    const identity = [
      sandboxGroupId ? `group ${sandboxGroupId}` : null,
      instanceId ? `sandbox ${instanceId}` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(", ");
    const target = identity ? ` (${identity})` : "";
    super(
      stage === "exec_readiness"
        ? `Sandbox backend "${backend}"${target} did not become command-ready within ${timeoutSeconds}s after creation or restore.`
        : `Sandbox backend "${backend}"${target} did not finish warming within ${timeoutSeconds}s while waiting for the elected sandbox creator.`,
    );
    this.name = "SandboxWarmingTimeoutError";
  }
}

export class SandboxExecReadinessTimeoutError extends SandboxWarmingTimeoutError {
  readonly code = "sandbox_exec_readiness_timeout" as const;

  constructor(
    backend: string,
    timeoutMs: number,
    identity: { sandboxGroupId?: string | null; instanceId?: string | null } = {},
  ) {
    super(
      backend,
      timeoutMs,
      "exec_readiness",
      identity.sandboxGroupId ?? null,
      identity.instanceId ?? null,
    );
    this.name = "SandboxExecReadinessTimeoutError";
  }
}

export class SandboxSiblingWarmingTimeoutError extends SandboxWarmingTimeoutError {
  readonly code = "sandbox_sibling_warming_timeout" as const;

  constructor(
    backend: string,
    timeoutMs: number,
    identity: { sandboxGroupId: string; instanceId?: string | null },
  ) {
    super(
      backend,
      timeoutMs,
      "sibling_warming",
      identity.sandboxGroupId,
      identity.instanceId ?? null,
    );
    this.name = "SandboxSiblingWarmingTimeoutError";
  }
}

/**
 * Out-of-band proof attached to one exact {@link SandboxExecReadinessTimeoutError}
 * thrown by the elected spawner: the box that missed its readiness budget was
 * freshly created by this caller (not an attached, resumed, or provider-continuity
 * box), it was never published warm, the provider terminated it, and the holder
 * was released. Only such an error may be replaced by re-entering admission.
 */
export const disposedUnreadyFreshSandboxErrors = new WeakSet<object>();

/** True only for a spawner readiness timeout whose unready fresh box is proven gone. */
export function isReplaceableFreshSandboxReadinessTimeout(error: unknown): boolean {
  return (
    error instanceof SandboxExecReadinessTimeoutError &&
    disposedUnreadyFreshSandboxErrors.has(error)
  );
}

/**
 * A burst of simultaneous turn starts can leave many freshly created provider
 * boxes command-unready at once. The single replacement re-enters admission
 * after a jittered pause so the replacement creates do not re-synchronize into
 * the same burst. Bounded to [2 s, 10 s).
 */
export const FRESH_SANDBOX_READINESS_REPLACEMENT_BASE_DELAY_MS = 2_000;

export const FRESH_SANDBOX_READINESS_REPLACEMENT_JITTER_MS = 8_000;

export function freshSandboxReadinessReplacementDelayMs(
  random: () => number = Math.random,
): number {
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON) : 0;
  return (
    FRESH_SANDBOX_READINESS_REPLACEMENT_BASE_DELAY_MS +
    Math.floor(unit * FRESH_SANDBOX_READINESS_REPLACEMENT_JITTER_MS)
  );
}

/** Replacements allowed per turn attempt, across every resumeBoxForTurn call. */
export const FRESH_SANDBOX_READINESS_REPLACEMENTS_PER_TURN_ATTEMPT = 1;

export type FreshSandboxReadinessReplacementBudget = { remaining: number };

export function createFreshSandboxReadinessReplacementBudget(): FreshSandboxReadinessReplacementBudget {
  return { remaining: FRESH_SANDBOX_READINESS_REPLACEMENTS_PER_TURN_ATTEMPT };
}

export function recordFreshSandboxReadinessReplacement(
  metrics: RuntimeMetricsHooks | undefined,
  backend: string,
  outcome: SandboxReadinessReplacementOutcome,
): void {
  try {
    metrics?.onSandboxReadinessReplacement?.({ backend, outcome });
  } catch {
    // Metrics emission must never affect sandbox recovery or error propagation.
  }
}

export async function sleepUnlessCancelled(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The exact attached caller that won warm->cold after proving the provider
 * instance gone. It is a lease supersession (the same logical turn recovers),
 * plus the lost id needed for one durable observability event. */
export class SandboxLeaseInstanceLostError extends SandboxLeaseSupersededError {
  constructor(
    sandboxGroupId: string,
    leaseEpoch: number,
    public readonly lostInstanceId: string,
  ) {
    super(sandboxGroupId, leaseEpoch);
    this.name = "SandboxLeaseInstanceLostError";
  }
}

// Bounded poll while a sibling spawner is mid cold-restore. The wait budget is
// user-facing and separate from the lease TTL heartbeat/reaper horizon.
export const WARMING_POLL_INTERVAL_MS = 250;

/**
 * A remote provider may return a sandbox handle before its command router
 * accepts the first exec. The upstream session's yieldTimeMs starts only after
 * sandbox.exec() returns, so it cannot bound that initial RPC. Probe it before
 * publishing the lease as warm and enforce our own wall-clock deadline.
 */
export async function waitForSandboxExecReadiness(
  established: EstablishedSandboxSession,
  timeoutMs = MODAL_EXEC_READINESS_TIMEOUT_MS,
  identity: { sandboxGroupId?: string | null } = {},
  signal?: AbortSignal,
): Promise<void> {
  try {
    await verifySandboxExecReadiness(established, timeoutMs, signal);
  } catch (error) {
    if (error instanceof SandboxExecReadinessError && error.code === "exec_probe_timeout") {
      throw new SandboxExecReadinessTimeoutError(established.backendId, timeoutMs, {
        sandboxGroupId: identity.sandboxGroupId ?? null,
        instanceId: established.instanceId,
      });
    }
    throw error;
  }
}

export class SnapshotTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`workspace snapshot timed out after ${timeoutMs}ms`);
    this.name = "SnapshotTimeoutError";
  }
}

export async function waitForWarmSnapshot(
  snapshot: Promise<unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cancelListener: (() => void) | undefined;
  try {
    await Promise.race([
      snapshot,
      ...(signal
        ? [
            new Promise<never>((_resolve, reject) => {
              cancelListener = () =>
                reject(signal.reason ?? new Error("workspace snapshot wait cancelled"));
              signal.addEventListener("abort", cancelListener, { once: true });
              if (signal.aborted) cancelListener();
            }),
          ]
        : []),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new SnapshotTimeoutError(timeoutMs)), timeoutMs);
        if (timeout && "unref" in timeout && typeof timeout.unref === "function") {
          timeout.unref();
        }
      }),
    ]);
    return true;
  } catch (error) {
    if (signal?.aborted) return false;
    if (error instanceof SnapshotTimeoutError) {
      console.error(
        "mid-session workspace snapshot wait timed out (turn unaffected)",
        safeSnapshotError(error),
      );
      return false;
    }
    return true;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
    if (cancelListener) signal?.removeEventListener("abort", cancelListener);
  }
}

export async function terminateEstablishedSandbox(
  established: EstablishedSandboxSession | null,
): Promise<boolean> {
  if (!established) return true;
  try {
    await terminateUnpublishedSandboxSession(established);
    return true;
  } catch (error) {
    if (isProviderSandboxNotFoundError(established.backendId, error)) {
      return true;
    }
    // Best-effort cleanup. A provider-side orphan sweep is the backstop.
    return false;
  }
}

export function recordSandboxWarmingTimeout(
  metrics: RuntimeMetricsHooks | undefined,
  error: unknown,
): void {
  if (!(error instanceof SandboxWarmingTimeoutError)) {
    return;
  }
  try {
    metrics?.onSandboxWarmingTimeout?.({ backend: error.backend, stage: error.stage });
  } catch {
    // Metrics emission must never affect sandbox recovery or error propagation.
  }
}
