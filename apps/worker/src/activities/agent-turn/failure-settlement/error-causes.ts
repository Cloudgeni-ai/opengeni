/** An error of the given class, directly or anywhere in the cause chain. */
export function hasErrorInCauseChain(
  error: unknown,
  type: abstract new (...args: never[]) => Error,
): boolean {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof type) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function findInCauseChain<T extends Error>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | null {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof type) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** An error code anywhere in the cause chain. */
export function hasErrorCodeInCauseChain(
  error: unknown,
  matches: (code: string) => boolean,
): boolean {
  return findErrorCodeInCauseChain(error, matches) !== null;
}

/** The first matching error code in the cause chain, outermost first. */
export function findErrorCodeInCauseChain(
  error: unknown,
  matches: (code: string) => boolean,
): string | null {
  let current = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && matches(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

const CORE_DISPATCH_AUTHORITY_LOST_CODES = new Set([
  "subscription_core_lease_lost",
  "subscription_core_access_lost",
  "subscription_core_source_disconnected",
  "subscription_core_source_unavailable",
]);

/**
 * The core turn lost the authority to dispatch on its account (its lease, its
 * access or its source), for any provider: an interruption alongside it is
 * settled by that path, never by an in-turn replay.
 */
export function coreDispatchAuthorityLost(error: unknown): boolean {
  return hasErrorCodeInCauseChain(
    error,
    (code) =>
      CORE_DISPATCH_AUTHORITY_LOST_CODES.has(code) || code.endsWith("_credential_lease_lost"),
  );
}
