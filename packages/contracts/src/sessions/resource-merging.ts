import { gitCredentialProviderForRepository } from "../files/repositories";
import {
  type ResourceRef,
  ResourceRefConflictError,
  assertUniqueResourceMountPaths,
  resourceMountPath,
} from "../files/resources";
import { LatencyMode } from "../models/latency";
import type { ReasoningEffort } from "../reasoning-effort";
import { gitRemoteIdentity, resourceMountPathCollisionKey } from "../repository-paths";
import type { ToolRef } from "../tools/tool-refs";

export function mergeToolRefs(existing: ToolRef[], additions: ToolRef[]): ToolRef[] {
  const byKey = new Map<string, ToolRef>();
  const order: string[] = [];
  for (const tool of [...existing, ...additions]) {
    const key = `${tool.kind}:${tool.id}`;
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, tool);
      order.push(key);
      continue;
    }
    // Strict wins: if the same server appears both optional and strict, the
    // strict occurrence upgrades the merged ref so an unavailable server fails

    // per-turn tool selections are combined.
    const optional = prior.optional === true && tool.optional === true ? true : undefined;
    const eager = mergeToolRefEager(prior.eager, tool.eager);
    const allowedTools =
      prior.allowedTools === undefined
        ? tool.allowedTools
        : tool.allowedTools === undefined
          ? prior.allowedTools
          : prior.allowedTools.filter((name) => tool.allowedTools!.includes(name));
    byKey.set(key, {
      kind: "mcp",
      id: prior.id,
      ...(optional ? { optional } : {}),
      ...(eager !== undefined ? { eager } : {}),
      ...(allowedTools !== undefined ? { allowedTools } : {}),
    });
  }
  return order.map((key) => byKey.get(key)!);
}

/**
 * Combine two eager markers for the same server: `true` wins, otherwise the
 * named tools are united in first-seen order. Undefined when neither asks for
 * anything on the first request.
 */
export function mergeToolRefEager(
  left: ToolRef["eager"],
  right: ToolRef["eager"],
): true | string[] | undefined {
  if (left === true || right === true) return true;
  const names = [...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])];
  return names.length > 0 ? [...new Set(names)] : undefined;
}

/**
 * The exact tools a ref puts on the first model request: every tool (`true`),
 * the named tools (a list), or none (absent/false).
 */
export function toolRefEagerToolNames(eager: ToolRef["eager"]): true | readonly string[] {
  if (eager === true) return true;
  return Array.isArray(eager) ? eager : [];
}

export function mergeResourceRefs(
  existing: ResourceRef[],
  additions: ResourceRef[],
  options: { rejectConflicts?: boolean } = {},
): ResourceRef[] {
  if (options.rejectConflicts) {
    assertUniqueResourceMountPaths(existing);
  }
  const out = [...existing];
  const mountPaths = new Map(
    existing.map(
      (resource) =>
        [resourceMountPathCollisionKey(resourceMountPath(resource)), stableJson(resource)] as const,
    ),
  );
  const identities = new Map(
    existing.map((resource) => [resourceIdentityKey(resource), stableJson(resource)] as const),
  );
  const exact = new Set(existing.map(stableJson));

  for (const resource of additions) {
    const serialized = stableJson(resource);
    if (exact.has(serialized)) {
      continue;
    }
    if (options.rejectConflicts) {
      const mountPath = resourceMountPath(resource);
      const existingAtMount = mountPaths.get(resourceMountPathCollisionKey(mountPath));
      if (existingAtMount && existingAtMount !== serialized) {
        throw new ResourceRefConflictError(`resource mount path is already attached: ${mountPath}`);
      }
      const identity = resourceIdentityKey(resource);
      const existingIdentity = identities.get(identity);
      if (existingIdentity && existingIdentity !== serialized) {
        throw new ResourceRefConflictError(
          `resource is already attached with different settings: ${identity}`,
        );
      }
    }
    out.push(resource);
    exact.add(serialized);
    identities.set(resourceIdentityKey(resource), serialized);
    mountPaths.set(resourceMountPathCollisionKey(resourceMountPath(resource)), serialized);
  }
  return out;
}

export function reasoningEffortForMetadata(
  metadata: Record<string, unknown>,
  fallback: ReasoningEffort,
): ReasoningEffort {
  const value = metadata.reasoningEffort;
  return value === "none" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
    ? value
    : fallback;
}

export function latencyModeForMetadata(
  metadata: Record<string, unknown>,
  fallback: LatencyMode = "standard",
): LatencyMode {
  const value = metadata.latencyMode;
  // Every LatencyMode; the scheduled-run admission trigger maps session
  // metadata with the same list.
  return (LatencyMode.options as readonly unknown[]).includes(value)
    ? (value as LatencyMode)
    : fallback;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

export function resourceIdentityKey(resource: ResourceRef): string {
  if (resource.kind === "file") {
    return `file:${resource.fileId}`;
  }
  return `repository:${gitRemoteIdentity(
    resource.uri,
    gitCredentialProviderForRepository(resource),
  )}`;
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, sortJson(nested)]),
    );
  }
  return value;
}
