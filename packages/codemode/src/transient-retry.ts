import { CodemodeTransportError } from "./errors";

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

const CODEMODE_TRANSIENT_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;

/** How long a client waits for an attempt catalog the worker has not stored yet. */
export const CODEMODE_CATALOG_NOT_READY_WAIT_MS = 30_000;

/**
 * A sandbox command can start before its attempt's tool catalog is stored
 * (sandbox tools no longer wait for remote tool lists). The API waits for the
 * catalog itself; an API that answers not-ready at once (an older one, or one
 * whose wait ran out) is asked again for a bounded time. A request is not
 * repeated when the last one took long enough (the API already waited) that
 * another would run past the deadline.
 */
export async function retryCatalogNotReady<T>(
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + CODEMODE_CATALOG_NOT_READY_WAIT_MS;
  for (let delayMs = 200; ; delayMs = Math.min(delayMs * 2, 1_000)) {
    const startedAt = Date.now();
    try {
      return await request();
    } catch (error) {
      const tookMs = Date.now() - startedAt;
      if (
        signal?.aborted ||
        !(error instanceof CodemodeTransportError) ||
        error.remoteCode !== "codemode_catalog_not_ready" ||
        error.retryable === false ||
        Date.now() + delayMs + tookMs > deadline
      ) {
        throw error;
      }
      await abortableDelay(delayMs, signal);
    }
  }
}

/** A server-declared transient failure whose outcome is known: nothing was applied. */
export function isTransientCodemodeTransportError(error: unknown): boolean {
  return (
    error instanceof CodemodeTransportError &&
    error.status !== null &&
    error.status >= 500 &&
    error.retryable === true &&
    error.outcomeUnknown !== true
  );
}

/** Bounded retry for idempotent journal requests (submit by operation id, read). */
export async function retryTransientCodemodeRequest<T>(
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      const delayMs = CODEMODE_TRANSIENT_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || signal?.aborted || !isTransientCodemodeTransportError(error)) {
        throw error;
      }
      await abortableDelay(delayMs + Math.floor(Math.random() * delayMs), signal);
    }
  }
}

export async function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    return;
  }
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
