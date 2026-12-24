import { nestedErrorRecords } from "@opengeni/db";
import {
  ProviderCommandInputOutcomeUnknownError,
  ProviderCommandStartOutcomeUnknownError,
} from "@opengeni/runtime";

export function findInCauseChain<T>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | null {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (current instanceof type) return current;
    if (seen.has(current)) break;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** Complete structured-cause graph or no recovery authority. Budget distinct
 * objects (including array containers), not queue positions/duplicate refs.
 * The separate link ceiling bounds huge duplicate arrays without truncating
 * them into permission. Cycles are harmless; overflow/unreadable edges hold. */
export function structuredRecoveryCauseGraph(error: unknown): Map<object, Set<object>> | null {
  const graph = new Map<object, Set<object>>();
  const queue: object[] = [];
  let links = 0;
  const add = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || graph.has(value)) return true;
    if (graph.size >= 64) return false;
    graph.set(value, new Set());
    queue.push(value);
    return true;
  };
  if (!add(error)) return null;
  try {
    for (const current of queue) {
      const record = current as Record<string, unknown>;
      const children = Array.isArray(current)
        ? current
        : ["cause", "original", "driverError", "error", "errors"].map((key) => record[key]);
      for (const child of children) {
        if (++links > 4096 || !add(child)) return null;
        if (child && typeof child === "object") graph.get(current)!.add(child);
      }
    }
  } catch {
    return null;
  }
  return graph;
}

// The generic turn-failure boundary also receives application/provider errors.
// A five-character code or generic severity alone does not establish a driver error.
export function findPostgresDriverError(error: unknown): Record<string, unknown> | null {
  for (const record of nestedErrorRecords(error)) {
    if (record.name === "PostgresError") return record;
  }
  return null;
}

export function isRawDatabaseQueryError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "query" in error &&
    typeof error.query === "string" &&
    "params" in error &&
    Array.isArray(error.params)
  );
}

export function isRawProviderCommandOutcomeUnknown(error: unknown): boolean {
  try {
    return (
      error instanceof ProviderCommandInputOutcomeUnknownError ||
      error instanceof ProviderCommandStartOutcomeUnknownError
    );
  } catch {
    return false;
  }
}

/** Up to 16 `cause` links, for when the full graph walk gives up. */
export function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let current = error; current && typeof current === "object";) {
    if (chain.includes(current) || chain.length >= 16) break;
    chain.push(current);
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      break;
    }
  }
  return chain;
}
