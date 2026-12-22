import { isRecord } from "@opengeni/contracts/values";
import { securityScopes } from "./openapi-filter";
import type { IntegrationDefinition } from "./types";

/** One operation a definition's generic path tools can find and call. */
export interface GenericPathOperation {
  readonly method: "get" | "put" | "post" | "delete" | "patch";
  readonly path: string;
  readonly summary?: string;
  /** Delegated scope alternatives the provider document declares, if any. */
  readonly scopes?: readonly (readonly string[])[];
}

const GENERIC_PATH_METHODS = ["get", "put", "post", "delete", "patch"] as const;

const GENERIC_PATH_SUMMARY_CHARS = 200;

/**
 * The operations under a definition's opted-in generic path scope, read from
 * the full (unfiltered) provider document. Empty when it hasn't opted in.
 */
export function genericPathScopeOperations(
  document: Record<string, unknown>,
  definition: IntegrationDefinition,
): readonly GenericPathOperation[] {
  if (definition.source.kind !== "openapi" || !definition.source.genericPathScope) return [];
  const scope = definition.source.genericPathScope;
  if (!isRecord(document.paths)) return [];
  const under = (path: string, prefixes: readonly string[]) =>
    prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  const documentScopes = securityScopes(document.security);
  const operations: GenericPathOperation[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    if (!under(path, scope.prefixes) || under(path, scope.excludedPrefixes ?? [])) continue;
    if (!isRecord(item)) continue;
    for (const method of GENERIC_PATH_METHODS) {
      const operation = item[method];
      if (!isRecord(operation)) continue;
      const text =
        typeof operation.summary === "string" && operation.summary.trim()
          ? operation.summary.trim()
          : typeof operation.description === "string"
            ? operation.description.trim()
            : "";
      const scopes =
        operation.security === undefined ? documentScopes : securityScopes(operation.security);
      operations.push({
        method,
        path,
        ...(text ? { summary: text.slice(0, GENERIC_PATH_SUMMARY_CHARS) } : {}),
        ...(scopes.length > 0 ? { scopes } : {}),
      });
    }
  }
  return operations.sort((left, right) =>
    left.path === right.path
      ? left.method.localeCompare(right.method)
      : left.path < right.path
        ? -1
        : 1,
  );
}
