import {
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  isClaudeSubscriptionProviderId,
  modelIdListIncludes,
} from "../claude-subscription-model-ids";

/**
 * Per-workspace model/provider availability policy (see @opengeni/db
 * workspace_model_policies). NULL fields = unrestricted; a non-null
 * allowedProviders is a strict allowlist over RESOLVED provider identities
 * (the built-in OpenAI/Azure client's id — "openai"/"azure" — including the
 * legacy null-resolution fallback; "codex-subscription" for the ChatGPT/Codex
 * overlay; registry providers by their declared ids); a non-null allowedModels
 * is an additional exact-model-id allowlist. Pure and shared so the API edge
 * (422) and the worker's authoritative post-resolution gate (fail-loud
 * turn.failed, never a silent remap) can never disagree on semantics.
 */
export type WorkspaceModelPolicyContract = {
  allowedProviders: string[] | null;
  allowedModels: string[] | null;
  /**
   * True: a listed model also allows its newer versions on the same route
   * (see {@link modelAllowlistAllows}). Omitted or false: exact ids only.
   */
  includeNewerModels?: boolean;
  /**
   * The model lists a model must pass, every one of them, each read with
   * {@link modelAllowlistAllows}: a workspace's own list and its
   * organization's ceiling. When present it decides the model check instead
   * of `allowedModels`/`includeNewerModels`, which then only describe the
   * narrowed exact list for older readers.
   */
  modelAllowlists?: readonly ModelAllowlist[];
  /**
   * False blocks every model whose workspace-facing cost is Opengeni credits
   * (`cost: "credits"`), whatever the two allowlists say, so credit models
   * added to the catalog later stay blocked too. Omitted reads as true.
   */
  allowCreditModels?: boolean;
};

/** One model allowlist and whether it also allows newer versions of its models. */
export type ModelAllowlist = {
  allowedModels: readonly string[] | null;
  includeNewerModels?: boolean | undefined;
};

/**
 * Whether one model list allows a model. Null allows every model; otherwise a
 * listed model is allowed. A list that includes newer models also allows a
 * model whose catalog-declared predecessors (`predecessorModelIds`, nearest
 * first, already limited to the same provider route, residency and cost)
 * include a listed model. Without `includeNewerModels` the predecessors are
 * ignored, so the list keeps its exact meaning.
 */
export function modelAllowlistAllows(
  list: ModelAllowlist,
  modelId: string,
  predecessorModelIds: PolicyPredecessorModelIds = [],
): boolean {
  const allowed = list.allowedModels;
  if (allowed === null) return true;
  if (modelIdListIncludes(allowed, modelId)) return true;
  if (list.includeNewerModels !== true) return false;
  const predecessors =
    typeof predecessorModelIds === "function" ? predecessorModelIds() : predecessorModelIds;
  return predecessors.some((predecessor) => modelIdListIncludes(allowed, predecessor));
}

/**
 * A model's older versions on the same route, nearest first, or a function
 * that reads them only when a list that includes newer models needs them.
 */
export type PolicyPredecessorModelIds = readonly string[] | (() => readonly string[]);

/** The model lists a policy's model check reads, in order. */
function policyModelAllowlists(policy: WorkspaceModelPolicyContract): readonly ModelAllowlist[] {
  if (policy.modelAllowlists) return policy.modelAllowlists;
  return [
    { allowedModels: policy.allowedModels, includeNewerModels: policy.includeNewerModels === true },
  ];
}

export type WorkspaceModelPolicyVerdict =
  | { allowed: true }
  | { allowed: false; reason: "provider" | "model" | "credits" };

/**
 * `chargesCredits` is required on purpose: every enforcement point must say
 * whether the candidate spends Opengeni credits (its configured `cost` is
 * "credits"), so the credit switch cannot be skipped by a caller that only
 * knows the provider and model ids. `predecessorModelIds` are the model's
 * catalog-declared older versions on the same route, nearest first
 * (`policyPredecessorIdsForModel`); they only count for a list that includes
 * newer models, and without them only exact entries match.
 */
export function evaluateWorkspaceModelPolicy(
  policy: WorkspaceModelPolicyContract | null | undefined,
  candidate: {
    providerId: string;
    modelId: string;
    chargesCredits: boolean;
    predecessorModelIds?: PolicyPredecessorModelIds | undefined;
  },
): WorkspaceModelPolicyVerdict {
  if (!policy) {
    return { allowed: true };
  }
  if (policy.allowCreditModels === false && candidate.chargesCredits) {
    return { allowed: false, reason: "credits" };
  }
  if (
    policy.allowedProviders !== null &&
    !policyAllowsProvider(policy.allowedProviders, candidate)
  ) {
    return { allowed: false, reason: "provider" };
  }
  let predecessors: readonly string[] | undefined;
  const readPredecessors = () => {
    const declared = candidate.predecessorModelIds ?? [];
    predecessors ??= typeof declared === "function" ? declared() : declared;
    return predecessors;
  };
  if (
    !policyModelAllowlists(policy).every((list) =>
      modelAllowlistAllows(list, candidate.modelId, readPredecessors),
    )
  ) {
    return { allowed: false, reason: "model" };
  }
  return { allowed: true };
}

/**
 * One provider rule for Claude subscription models, whichever id form the
 * model or the stored policy uses: the canonical provider, or the
 * organization provider every older form already required, admits them all.
 */
function policyAllowsProvider(
  allowedProviders: readonly string[],
  candidate: { providerId: string },
): boolean {
  if (!isClaudeSubscriptionProviderId(candidate.providerId))
    return allowedProviders.includes(candidate.providerId);
  return (
    allowedProviders.includes(CLAUDE_SUBSCRIPTION_PROVIDER_ID) ||
    allowedProviders.includes(LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID)
  );
}
