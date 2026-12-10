import {
  evaluateWorkspaceModelPolicy,
  type ModelAllowlist,
  type WorkspaceModelPolicyContract,
  type WorkspaceModelPolicyVerdict,
} from "@opengeni/contracts";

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
 */
export type PolicyPredecessorResolver = (
  modelId: string,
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

/**
 * `evaluateWorkspaceModelPolicy` with predecessors read only when they could
 * change the answer: the model failed only the model lists, and one of them
 * includes newer models.
 */
export async function evaluateWorkspaceModelPolicyWithSuccessors(
  policy: WorkspaceModelPolicyContract,
  candidate: { providerId: string; modelId: string; chargesCredits: boolean },
  resolvePredecessors: PolicyPredecessorResolver | undefined = configuredPredecessorResolver,
): Promise<WorkspaceModelPolicyVerdict> {
  const verdict = evaluateWorkspaceModelPolicy(policy, candidate);
  if (
    verdict.allowed ||
    verdict.reason !== "model" ||
    !resolvePredecessors ||
    !policy.modelAllowlists?.some((list) => list.includeNewerModels === true)
  ) {
    return verdict;
  }
  let predecessorModelIds: readonly string[] = [];
  try {
    predecessorModelIds = await resolvePredecessors(candidate.modelId);
  } catch {
    return verdict;
  }
  return evaluateWorkspaceModelPolicy(policy, { ...candidate, predecessorModelIds });
}
