import {
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
  sandboxDeadlineMandatoryCaptureLeadMs,
} from "@opengeni/config";
import type { LeaseSnapshot } from "@opengeni/db";
import { workspaceCaptureStillRunning } from "@opengeni/runtime/sandbox";
import { Context } from "@temporalio/activity";
import { createHash } from "node:crypto";
import { sandboxDrainCaptureRetryDelayMs } from "../../sandbox-reaper-contract";

const drainCaptureFailures = new WeakSet<object>();

/** Record that this drain failed because the box's workspace could not be saved. */
export function markSandboxDrainCaptureFailure(error: unknown): void {
  if (typeof error === "object" && error !== null) drainCaptureFailures.add(error);
}

/**
 * Whether a drain failed because the box's workspace could not be saved (the
 * provider capture rejected or timed out), as opposed to a failure after a
 * save, such as termination or publication.
 */
export function isSandboxDrainCaptureFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && drainCaptureFailures.has(error);
}

export class SandboxProviderCaptureTimeoutError extends Error {
  readonly name = "SandboxProviderCaptureTimeoutError";

  constructor(
    public readonly sandboxGroupId: string,
    public readonly backend: string,
    public readonly timeoutMs: number,
    public readonly leaseEpoch: number,
    public readonly instanceId: string,
  ) {
    super(
      `sandbox ${sandboxGroupId} epoch ${leaseEpoch} ${backend} instance ${instanceId} ` +
        `workspace capture exceeded ${timeoutMs}ms; ` +
        "the exact durable claim remains fenced while its provider response settles",
    );
  }
}

export async function awaitProviderCaptureWithLatePublication<T>(input: {
  capture: Promise<T>;
  timeoutMs: number;
  timeoutError: SandboxProviderCaptureTimeoutError;
  publishLate: (value: T) => Promise<void>;
  observeLateFailure: (error: unknown) => void;
  observeLatePublicationFailure: (error: unknown) => void;
  /** Called once the detached late path has fully settled (after publication
   * or failure handling), never on the in-budget path. */
  onLateSettled?: () => void | Promise<void>;
}): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = input.timeoutError;
  try {
    return await Promise.race([
      input.capture,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(timeoutError), input.timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error !== timeoutError) throw error;
    // Promise cancellation is not a generic SandboxSession contract. Keep the
    // exact failed activity's result path alive in-process, but permit only the
    // durable archive publication: never provider teardown or a cold commit from
    // an activity Temporal has already rejected. A replaced claim fences this
    // callback; Modal candidates then flow to artifact-ledger GC.
    const settled = async () => {
      try {
        await input.onLateSettled?.();
      } catch {
        // Settlement bookkeeping cannot surface as an unhandled rejection.
      }
    };
    void input.capture
      .then(input.publishLate, input.observeLateFailure)
      .catch(input.observeLatePublicationFailure)
      .then(settled, settled);
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export type SandboxDrainCaptureAttempt = {
  operationId: string;
  captureId: string;
  attempt: number;
  /** Durable child input, frozen when the workflow was created. Never
   * re-derive this from a later deployment's config/formula. */
  captureTimeoutMs: number;
};

export class SandboxDrainRecoveryDeferredError extends Error {
  readonly name: string = "SandboxDrainRecoveryDeferredError";
}

/** A full drain snapshot of this lease epoch failed recently: wait out its
 * capped exponential backoff before starting another one. */
export class SandboxDrainCaptureBackoffError extends SandboxDrainRecoveryDeferredError {
  override readonly name: string = "SandboxDrainCaptureBackoffError";
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

/** Time left in this lease's drain snapshot backoff, or zero. No backoff once
 * the provider deadline is inside the mandatory pre-deadline save window, and
 * none that would run past that window's start: there, waiting would only let
 * the provider end the box uncaptured. */
export function sandboxDrainCaptureBackoffRemainingMs(
  lease: Pick<LeaseSnapshot, "drainCaptureFailures" | "providerDeadlineAt">,
  settings: Parameters<typeof sandboxDeadlineMandatoryCaptureLeadMs>[0],
  nowMs = Date.now(),
): number {
  const failures = lease.drainCaptureFailures;
  if (!failures || failures.count <= 0 || !failures.lastFailedAt) return 0;
  const backoffMs = Math.max(
    0,
    failures.lastFailedAt.getTime() + sandboxDrainCaptureRetryDelayMs(failures.count) - nowMs,
  );
  if (!lease.providerDeadlineAt) return backoffMs;
  const windowStartsInMs =
    lease.providerDeadlineAt.getTime() - sandboxDeadlineMandatoryCaptureLeadMs(settings) - nowMs;
  return Math.min(backoffMs, Math.max(0, windowStartsInMs));
}

/** Full drain snapshots of one lease epoch that must fail before the drain
 * tries a reduced save instead. */
export const SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILURES = 3;

/** Outside the pre-deadline save window, drain snapshots must also have kept
 * failing this long before a reduced save: it gives up rebuildable folders,
 * which a passing provider problem does not justify. */
export const SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILING_MS = 15 * 60_000;

/** How long a lease epoch's drain snapshots may keep failing before a failed
 * reduced save stops the box instead of retrying. Inside the pre-deadline
 * save window there is no such grace: the provider ends the box soon anyway. */
export const SANDBOX_DRAIN_ABANDON_AFTER_FAILING_MS = 60 * 60_000;

/** Largest workspace (after leaving rebuildable folders out) a reduced save
 * reads into worker memory and uploads to object storage. */
export const SANDBOX_DRAIN_REDUCED_CAPTURE_MAX_BYTES = 256 * 1024 * 1024;

/** Without object storage the reduced save is stored inline in the lease. */
export const SANDBOX_DRAIN_REDUCED_INLINE_CAPTURE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A drain's bounded answer to Modal native snapshots that keep failing.
 * `reduced`: save a portable archive without rebuildable folders (see
 * `REBUILDABLE_WORKSPACE_DIRECTORY_NAMES`) instead of another full snapshot.
 * `abandonOnFailure`: if that save fails, times out or cannot be stored, stop
 * the box deliberately rather than keep it draining until the provider ends
 * it. `abandonWhenUnavailable`: stop it too when no reduced save can be tried
 * at all; only inside the save window, where the provider ends the box soon
 * anyway. Elsewhere a full snapshot is still the only chance, so it retries.
 */
export type SandboxDrainCaptureFallback = {
  reduced: true;
  abandonOnFailure: boolean;
  abandonWhenUnavailable: boolean;
  /** The provider ends the box soon: a reduced save that is still running
   * when the wait ends also stops it, instead of being left to finish. */
  inSaveWindow: boolean;
};

export function sandboxDrainCaptureFallback(
  lease: Pick<LeaseSnapshot, "drainCaptureFailures" | "providerDeadlineAt">,
  settings: Parameters<typeof sandboxDeadlineMandatoryCaptureLeadMs>[0],
  backend: string,
  nowMs = Date.now(),
): SandboxDrainCaptureFallback | null {
  if (backend !== "modal") return null;
  const failures = lease.drainCaptureFailures;
  const count = failures?.count ?? 0;
  if (count <= 0) return null;
  const inSaveWindow =
    lease.providerDeadlineAt !== null &&
    lease.providerDeadlineAt.getTime() - sandboxDeadlineMandatoryCaptureLeadMs(settings) <= nowMs;
  const failingSinceMs = failures?.firstFailedAt?.getTime();
  const failingForMs = failingSinceMs === undefined ? 0 : nowMs - failingSinceMs;
  if (
    !inSaveWindow &&
    (count < SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILURES ||
      failingForMs < SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILING_MS)
  ) {
    return null;
  }
  return {
    reduced: true,
    abandonOnFailure: inSaveWindow || failingForMs >= SANDBOX_DRAIN_ABANDON_AFTER_FAILING_MS,
    abandonWhenUnavailable: inSaveWindow,
    inSaveWindow,
  };
}

/**
 * Drain captures still physically running in this worker, keyed by exact lease
 * epoch and provider instance. A capture that outlives its attempt's budget
 * keeps running and may publish late through its claim's provider-request
 * lineage. A parallel-read provider (Docker, for one) also lets the next
 * attempt replace that unpublished claim at once and start its own full read,
 * so a capture slower than the retry interval used to gain one more concurrent
 * read and host spool per retry. This keeps one physical capture per lease
 * epoch and instance in each worker; the durable claim still decides which
 * archive publishes, and a capture started by another worker (or one that died
 * with its process) is handled by the ordinary claim replacement. An entry
 * older than the longest durable capture window no longer defers, so a
 * provider call that never settles cannot pin the lease to this worker forever.
 */
type SettlingDrainCapture = {
  startedAtMs: number;
  /** The capture itself has rejected (its hard bound expired), so nothing can
   * publish from it, but its tar may still be reading inside the box. */
  remoteOnly: boolean;
};

const settlingDrainCaptures = new Map<string, Set<SettlingDrainCapture>>();

/** How long a drain that stops its box after failed saves waits, after the
 * stop, for a save of the same attempt that outlived its wait to finish
 * storing, so a save landing then is not reported as lost. */
export const SANDBOX_DRAIN_STOP_LATE_SAVE_SETTLE_MS = 15_000;

/** Below this, Temporal's own retry schedule is already about as soon. */
export const SANDBOX_DRAIN_CAPTURE_MIN_RETRY_HINT_MS = 1_000;

type DrainCaptureIdentity = {
  sandboxGroupId: string;
  leaseEpoch: number;
  instanceId: string | null;
};

function drainCaptureKey(lease: DrainCaptureIdentity & { instanceId: string }): string {
  return JSON.stringify([lease.sandboxGroupId, lease.leaseEpoch, lease.instanceId]);
}

/** `capture` while this worker still runs (or publishes, or removes the spool
 * of) a drain capture of this exact lease epoch and instance; `reduced_tar`
 * while only the box-side tar of a reduced save whose bound expired may still
 * be reading; otherwise null. */
export function sandboxDrainCaptureSettlingInProcess(
  lease: DrainCaptureIdentity,
  nowMs = Date.now(),
): "capture" | "reduced_tar" | null {
  if (!lease.instanceId) return null;
  const entries = settlingDrainCaptures.get(
    drainCaptureKey({ ...lease, instanceId: lease.instanceId }),
  );
  let state: "reduced_tar" | null = null;
  for (const entry of entries ?? []) {
    if (nowMs - entry.startedAtMs >= SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS) continue;
    if (!entry.remoteOnly) return "capture";
    state = "reduced_tar";
  }
  return state;
}

/** Tracks one physical capture. The returned release takes the capture's
 * rejection, if any: a reduced save whose bound expired keeps its slot until
 * its tar has returned, so no retry starts a second one next to it. */
export function trackSettlingDrainCapture(lease: DrainCaptureIdentity): (error?: unknown) => void {
  if (!lease.instanceId) return () => undefined;
  const key = drainCaptureKey({ ...lease, instanceId: lease.instanceId });
  const entry: SettlingDrainCapture = { startedAtMs: Date.now(), remoteOnly: false };
  const entries = settlingDrainCaptures.get(key) ?? new Set<SettlingDrainCapture>();
  entries.add(entry);
  settlingDrainCaptures.set(key, entries);
  let released = false;
  const release = () => {
    const current = settlingDrainCaptures.get(key);
    current?.delete(entry);
    if (current?.size === 0) settlingDrainCaptures.delete(key);
  };
  return (error?: unknown) => {
    if (released) return;
    released = true;
    const stillRunning = workspaceCaptureStillRunning(error);
    if (!stillRunning) {
      release();
      return;
    }
    entry.remoteOnly = true;
    // A tar that never returns stops deferring at the same bound
    // (sandboxDrainCaptureSettlingInProcess); drop its entry then as well.
    const expiry = setTimeout(
      release,
      Math.max(0, entry.startedAtMs + SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS - Date.now()),
    );
    (expiry as { unref?: () => void }).unref?.();
    const settled = () => {
      clearTimeout(expiry);
      release();
    };
    void stillRunning.then(settled, settled);
  };
}

/** Stable UUID per logical operation + Temporal attempt. Attempt one uses the
 * operation id itself; later attempts are SHA-256-derived UUIDv5-shaped values.
 * This makes the DB receipt idempotent even if an activity delivery is replayed. */
export function sandboxDrainCaptureId(operationId: string, attempt: number): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)) {
    throw new Error("Sandbox drain operation id is invalid");
  }
  if (!Number.isSafeInteger(attempt) || attempt <= 0) {
    throw new Error("Sandbox drain activity attempt is invalid");
  }
  if (attempt === 1) return operationId.toLowerCase();
  const bytes = createHash("sha256")
    .update(`opengeni:sandbox-drain:${operationId.toLowerCase()}:${attempt}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sandboxDrainActivityAttempt(): number {
  try {
    const attempt = Context.current().info.attempt;
    return Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1;
  } catch {
    return 1;
  }
}
