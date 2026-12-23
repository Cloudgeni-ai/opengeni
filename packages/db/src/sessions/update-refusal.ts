import type { SessionSystemUpdateKind } from "@opengeni/contracts";

/** The pending update a claim was admitting when it failed. */
export type RefusedSystemUpdate = { id: string; kind: SessionSystemUpdateKind | string };

const refusedUpdates = new WeakMap<object, RefusedSystemUpdate>();

/**
 * Remember that `error` came from admitting this one update. The error itself
 * is unchanged, so its class and its classification stay what they were. The
 * innermost name wins; without an update the error stays unnamed.
 */
export function namingRefusedUpdate<E>(update: RefusedSystemUpdate | null | undefined, error: E) {
  if (update && typeof error === "object" && error !== null && !refusedSystemUpdate(error)) {
    refusedUpdates.set(error, { id: update.id, kind: update.kind });
  }
  return error;
}

/**
 * Run a check that reads only this update's own accepted data (or the rows it
 * points at). Never wrap a check of the session, the receiving context or
 * another update: the settlement drops exactly the update named here.
 */
export function whileAdmitting<T>(
  update: RefusedSystemUpdate | null | undefined,
  check: () => T,
): T {
  try {
    const result = check();
    if (result instanceof Promise) {
      return result.catch((error: unknown) => {
        throw namingRefusedUpdate(update, error);
      }) as T;
    }
    return result;
  } catch (error) {
    throw namingRefusedUpdate(update, error);
  }
}

/** The update a failed claim names, or null when it cannot say. Wrappers are
 * followed through `cause` (bounded and cycle-safe). */
export function refusedSystemUpdate(error: unknown): RefusedSystemUpdate | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    const update = refusedUpdates.get(current);
    if (update) return update;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}
