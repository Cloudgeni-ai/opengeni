import type { LeaseSnapshot } from "@opengeni/db";
import {
  ChannelAUnavailableError,
  type EstablishedSandboxSession,
  SandboxDirectOperationAbandonedError,
} from "@opengeni/runtime/sandbox";
import { isRetryableControllerTransport } from "../../controller-data-plane";

/**
 * Provider handles are lightweight references to a lease-owned sandbox, but
 * reconstructing one is not free: Modal resume-by-id plus its first command can
 * dominate a small Git/files read. Workspace panels issue several independent
 * Channel-A requests together, so reuse the exact fenced handle briefly instead
 * of making every request reattach to the same warm instance.
 *
 * The key includes the session, lease epoch, and immutable provider instance id.
 * A rotation can therefore never inherit an old handle. Entries are bounded and
 * expire opportunistically; eviction only drops local references and never
 * terminates the lease-owned sandbox.
 */
// Read/viewer handles and process-capable handles deliberately have separate
// caches. The pinned Modal patch rotates a handle's command-router transport in
// place, while a typed read failure below still gets one fresh-handle fallback.
// Periodically rebuilding a healthy hot read handle would add multi-second
// stalls, so both caches keep the pre-existing five-minute IDLE lifetime.
//
// Modal and Unix/Docker SDK sessions retain yielded exec/PTY process objects in
// a process-local map; rebuilding the wrapper cannot reconstruct those objects
// from the numeric provider session id. Reads therefore never enter or evict
// the process cache merely to refresh their own transport.
const CHANNEL_A_READ_HANDLE_CACHE_IDLE_TTL_MS = 5 * 60_000;

const CHANNEL_A_PROCESS_HANDLE_CACHE_IDLE_TTL_MS = 5 * 60_000;

const CHANNEL_A_HANDLE_CACHE_MAX_ENTRIES = 64;

type CachedReadHandle = {
  promise: Promise<EstablishedSandboxSession>;
  lastUsedAtMonotonicMs: number;
};

type CachedProcessHandle = {
  promise: Promise<EstablishedSandboxSession>;
  lastUsedAtMonotonicMs: number;
};

export type EstablishedHandleCacheKind = "read" | "process" | "none";

export const establishedReadHandleCache = new Map<string, CachedReadHandle>();

export const establishedProcessHandleCache = new Map<string, CachedProcessHandle>();

export function establishedHandleCacheKey(
  workspaceId: string,
  sessionId: string,
  lease: LeaseSnapshot,
): string {
  return [workspaceId, sessionId, lease.leaseEpoch, lease.instanceId ?? ""].join("\u0000");
}

export function isChannelAHandleCacheEntryFresh(
  lastUsedAtMonotonicMs: number,
  nowMonotonicMs: number,
  idleTtlMs = CHANNEL_A_READ_HANDLE_CACHE_IDLE_TTL_MS,
): boolean {
  return nowMonotonicMs - lastUsedAtMonotonicMs < idleTtlMs;
}

export function isChannelAProcessHandleCacheEntryFresh(
  lastUsedAtMonotonicMs: number,
  nowMonotonicMs: number,
  idleTtlMs = CHANNEL_A_PROCESS_HANDLE_CACHE_IDLE_TTL_MS,
): boolean {
  return nowMonotonicMs - lastUsedAtMonotonicMs < idleTtlMs;
}

function pruneEstablishedReadHandleCache(nowMonotonicMs: number): void {
  for (const [key, entry] of establishedReadHandleCache) {
    if (!isChannelAHandleCacheEntryFresh(entry.lastUsedAtMonotonicMs, nowMonotonicMs)) {
      establishedReadHandleCache.delete(key);
    }
  }
}

function pruneEstablishedProcessHandleCache(nowMonotonicMs: number): void {
  for (const [key, entry] of establishedProcessHandleCache) {
    if (!isChannelAProcessHandleCacheEntryFresh(entry.lastUsedAtMonotonicMs, nowMonotonicMs)) {
      establishedProcessHandleCache.delete(key);
    }
  }
}

function enforceEstablishedHandleCacheSize<T>(cache: Map<string, T>): void {
  while (cache.size > CHANNEL_A_HANDLE_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

async function establishCachedReadHandle(
  key: string,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  const now = performance.now();
  pruneEstablishedReadHandleCache(now);
  const cached = establishedReadHandleCache.get(key);
  if (cached) {
    cached.lastUsedAtMonotonicMs = now;
    // Refresh insertion order so the bounded map evicts the least-recently used
    // exact lease identity first.
    establishedReadHandleCache.delete(key);
    establishedReadHandleCache.set(key, cached);
    return await cached.promise;
  }

  const promise = establish();
  const entry: CachedReadHandle = { promise, lastUsedAtMonotonicMs: now };
  establishedReadHandleCache.set(key, entry);
  enforceEstablishedHandleCacheSize(establishedReadHandleCache);
  try {
    return await promise;
  } catch (error) {
    if (establishedReadHandleCache.get(key) === entry) establishedReadHandleCache.delete(key);
    throw error;
  }
}

async function establishCachedProcessHandle(
  key: string,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  const now = performance.now();
  pruneEstablishedProcessHandleCache(now);
  const cached = establishedProcessHandleCache.get(key);
  if (cached) {
    cached.lastUsedAtMonotonicMs = now;
    establishedProcessHandleCache.delete(key);
    establishedProcessHandleCache.set(key, cached);
    return await cached.promise;
  }

  const promise = establish();
  const entry: CachedProcessHandle = { promise, lastUsedAtMonotonicMs: now };
  establishedProcessHandleCache.set(key, entry);
  enforceEstablishedHandleCacheSize(establishedProcessHandleCache);
  try {
    return await promise;
  } catch (error) {
    if (establishedProcessHandleCache.get(key) === entry) {
      establishedProcessHandleCache.delete(key);
    }
    throw error;
  }
}

/** Reuse the exact lease-fenced provider handle across API-direct surfaces.
 * Stream capability negotiation and the first Files/Changes reads commonly run
 * back-to-back; sharing this handle avoids paying the same Modal resume twice. */
export async function establishCachedChannelAHandle(
  workspaceId: string,
  sessionId: string,
  lease: LeaseSnapshot,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  return await establishCachedReadHandle(
    establishedHandleCacheKey(workspaceId, sessionId, lease),
    establish,
  );
}

export async function establishCachedChannelAProcessHandle(
  workspaceId: string,
  sessionId: string,
  lease: LeaseSnapshot,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  return await establishCachedProcessHandle(
    establishedHandleCacheKey(workspaceId, sessionId, lease),
    establish,
  );
}

/**
 * Run independent, side-effect-free Channel-A reads concurrently without
 * releasing the direct-request holder while sibling provider commands are
 * still settling. A typed temporary-unavailable failure is retried exactly
 * once after every first attempt has settled; validation, conflict, not-found,
 * and unknown failures are never replayed.
 */
export async function runConcurrentChannelAReads<T>(
  operations: readonly (() => Promise<T>)[],
): Promise<T[]> {
  const values = new Array<T>(operations.length);
  const first = await Promise.allSettled(
    operations.map((operation) => Promise.resolve().then(operation)),
  );
  const retryIndexes: number[] = [];

  for (const [index, result] of first.entries()) {
    if (result.status === "fulfilled") {
      values[index] = result.value;
      continue;
    }
    if (!(result.reason instanceof ChannelAUnavailableError)) {
      throw result.reason;
    }
    retryIndexes.push(index);
  }

  if (retryIndexes.length === 0) return values;

  const retried = await Promise.allSettled(
    retryIndexes.map((index) => Promise.resolve().then(operations[index]!)),
  );
  for (const [retryIndex, result] of retried.entries()) {
    if (result.status === "rejected") throw result.reason;
    values[retryIndexes[retryIndex]!] = result.value;
  }
  return values;
}

type ChannelAReadRecoveryOptions = {
  /** Modal may expose one more stale command-router route after the first
   * successful handle rebuild. Keep this closed and statically bounded. */
  maxFreshHandleRetries?: 1 | 2;
  /** Explicit opt-out overrides every transport/provider retry classification. */
  allowOperationReplay?: boolean | undefined;
  /** Never start another provider attempt after the originating request ends. */
  waitSignal?: AbortSignal | undefined;
  /** Additional callback-specific failure that is safe to replay. */
  retryableError?: ((error: unknown) => boolean) | undefined;
};

/** Retry a side-effect-free Channel-A read only after the caller has discarded
 * and freshly re-established its provider handle. The ordinary provider-neutral
 * contract allows one retry; Modal opts into one additional rebuild because a
 * command-router rollover can outlive the first replacement handle. Provider
 * commands are never replayed for validation/conflict/unknown errors, mutation
 * routes never call this helper, and request cancellation stops recovery before
 * another provider command begins. */
export async function runChannelAReadWithFreshHandleRetry<T>(
  run: () => Promise<T>,
  refreshHandle: (attempt: 1 | 2) => Promise<void>,
  options: ChannelAReadRecoveryOptions = {},
): Promise<T> {
  const maxFreshHandleRetries = options.maxFreshHandleRetries ?? 1;
  for (let retries = 0; ; retries += 1) {
    options.waitSignal?.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      const retryable =
        error instanceof ChannelAUnavailableError || options.retryableError?.(error) === true;
      if (
        options.allowOperationReplay === false ||
        !retryable ||
        retries >= maxFreshHandleRetries
      ) {
        throw error;
      }
      options.waitSignal?.throwIfAborted();
      const attempt = retries === 0 ? 1 : 2;
      await refreshHandle(attempt);
    }
  }
}

export function shouldEvictChannelAHandleAfterError(
  error: unknown,
  cacheKind: EstablishedHandleCacheKind,
): boolean {
  return (
    cacheKind === "read" &&
    (error instanceof ChannelAUnavailableError ||
      isRetryableControllerTransport(error) ||
      (error instanceof SandboxDirectOperationAbandonedError &&
        error.reason === "provider_failures"))
  );
}

export function evictAllEstablishedHandles(key: string): void {
  establishedReadHandleCache.delete(key);
  establishedProcessHandleCache.delete(key);
}

export function rememberEstablishedHandle(
  key: string,
  established: EstablishedSandboxSession,
  cacheKind: Exclude<EstablishedHandleCacheKind, "none">,
): void {
  const now = performance.now();
  if (cacheKind === "read") {
    pruneEstablishedReadHandleCache(now);
    establishedReadHandleCache.delete(key);
    establishedReadHandleCache.set(key, {
      promise: Promise.resolve(established),
      lastUsedAtMonotonicMs: now,
    });
    enforceEstablishedHandleCacheSize(establishedReadHandleCache);
    return;
  }
  pruneEstablishedProcessHandleCache(now);
  establishedProcessHandleCache.delete(key);
  establishedProcessHandleCache.set(key, {
    promise: Promise.resolve(established),
    lastUsedAtMonotonicMs: now,
  });
  enforceEstablishedHandleCacheSize(establishedProcessHandleCache);
}

// Drop a transiently-established, NON-OWNED handle WITHOUT terminating the box.
// The box is owned by the LEASE (resumed by id); this handle is incidental.
//
// CRITICAL (deployed-integration bug, prove-it D2): a provider session's
// `close()` is NOT a neutral local-resource free — Modal's session.close() calls
// sandbox.terminate(), KILLING THE BOX. Calling it after each Channel-A op
// destroyed the box mid-flight, so a subsequent fs.read/git/exec hit a different
// (cold-restored) box and 404'd. We DO NOT close the session; only the reaper
// (provider stop at refcount 0) terminates a box.
export async function dropEstablishedHandle(
  established: EstablishedSandboxSession | undefined,
): Promise<void> {
  // No-op beyond dropping the reference: the lease owns lifecycle, the reaper
  // owns teardown. Never session.close()/terminate() a non-owned handle here.
  void established;
}
