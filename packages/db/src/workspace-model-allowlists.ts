import type { ModelAllowlist } from "@opengeni/contracts";
import type { Database } from "./database";

/** One saved model allowlist layer: a workspace's own policy or its organization's. */
export type WorkspaceModelAllowlistLayer = {
  allowedModels: string[] | null;
  includeNewerModels?: boolean | undefined;
};

/**
 * A model's catalog-declared older versions on the same route, nearest first
 * (`policyPredecessorIdsForModel`). Called only when a policy that includes
 * newer models doesn't list the model itself, so policies that don't opt in
 * never pay for it. A failure reads as none: exact ids only.
 *
 * `readDb` is the transaction the caller already holds, when it holds one:
 * a catalog read then goes through it, never through another pool
 * connection, and never waits on a read another caller started.
 */
export type PolicyPredecessorResolver = (
  modelId: string,
  readDb?: Database,
) => readonly string[] | Promise<readonly string[]>;

let configuredPredecessorResolver: PolicyPredecessorResolver | undefined;

/**
 * Install how this process reads catalog predecessors for the policy checks
 * that run inside the database layer (subscription placement and funding).
 * The API and workers install it at startup; until then, and in processes
 * that never do, those checks match exact ids only, which can only be
 * narrower than the full check, never wider.
 */
export function configurePolicyPredecessorResolver(
  resolver: PolicyPredecessorResolver | undefined,
): void {
  configuredPredecessorResolver = resolver;
}

/** The resolver `configurePolicyPredecessorResolver` installed, if any. */
export function policyPredecessorResolver(): PolicyPredecessorResolver | undefined {
  return configuredPredecessorResolver;
}

/**
 * Each layer's model list with its own newer-version choice, when any layer
 * includes newer models. A newer model is checked against each list on its
 * own, so a workspace list of `gpt-6.1` under an organization list of
 * `gpt-6.1` that includes newer models allows `gpt-6.2` only when the
 * workspace includes newer models too. Undefined when neither does: the
 * narrowed exact list then decides, exactly as before.
 */
export function workspaceModelAllowlists(
  organization: WorkspaceModelAllowlistLayer | null,
  workspace: WorkspaceModelAllowlistLayer | null,
): ModelAllowlist[] | undefined {
  if (organization?.includeNewerModels !== true && workspace?.includeNewerModels !== true) {
    return undefined;
  }
  return [organization, workspace].flatMap((layer) =>
    layer && layer.allowedModels !== null
      ? [
          {
            allowedModels: layer.allowedModels,
            includeNewerModels: layer.includeNewerModels === true,
          },
        ]
      : [],
  );
}

/** Catalog predecessors by model id, resolved before a transaction opens. */
export type PolicyPredecessorsByModel = ReadonlyMap<string, readonly string[]>;

/**
 * Read the catalog predecessors of these models with the process resolver
 * before the caller opens its transaction. A caller that already holds a
 * transaction passes it as `readDb`, so a catalog read goes through that
 * connection instead of waiting for another one while it holds locks. A
 * failed read leaves the model without predecessors: exact ids only.
 */
export async function resolvePolicyPredecessors(
  modelIds: readonly string[],
  readDb?: Database,
  resolvePredecessors: PolicyPredecessorResolver | undefined = configuredPredecessorResolver,
): Promise<PolicyPredecessorsByModel> {
  const predecessors = new Map<string, readonly string[]>();
  if (!resolvePredecessors) return predecessors;
  for (const modelId of new Set(modelIds)) {
    try {
      const resolved = await resolvePredecessors(modelId, readDb);
      if (resolved.length) predecessors.set(modelId, resolved);
    } catch {
      // The catalog can't be read: exact ids for the rest, without retrying per model.
      break;
    }
  }
  return predecessors;
}
