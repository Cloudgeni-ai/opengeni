import {
  type Settings,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  canonicalizeConfiguredModelId,
  configuredModels,
} from "@opengeni/config";
import type { ModelContextUsageSummary } from "@opengeni/contracts";

/** A request's context summary before its response reports the input tokens. */
export type ModelCallContextSummaryDraft = Omit<ModelContextUsageSummary, "inputTokens">;

export function modelUsageSourceKey(input: {
  responseId?: string | null | undefined;
  dispatchId: string | null;
  positionalKey: string;
}): string {
  if (input.responseId) {
    return input.responseId;
  }
  return input.dispatchId ? `${input.dispatchId}:${input.positionalKey}` : input.positionalKey;
}

/** Legacy aggregate usage may only debit a policy shared by its completed calls. */
export function aggregateCreditPolicyRevision(input: {
  responseRevisions: ReadonlySet<number | undefined>;
  lastAdmittedRevision: number | undefined;
  chargesOpenGeniCredits: boolean;
  totalTokens: number | null;
}): number | undefined {
  if (
    input.chargesOpenGeniCredits &&
    input.responseRevisions.size > 1 &&
    (input.totalTokens ?? 0) > 0
  ) {
    throw new Error("Aggregate model usage spans different credit policy revisions");
  }
  // Bind the completed response, even if later preparation changed admission.
  // Older runtimes without response callbacks retain their admitted snapshot.
  return input.responseRevisions.size === 1
    ? input.responseRevisions.values().next().value
    : input.lastAdmittedRevision;
}

const modelMetricProductIds = new WeakMap<Settings, Map<string, string>>();

/**
 * The bounded `model` metric label: the deployment catalog product id for a
 * catalog model, or `custom` for a workspace-owned model (workspace gateway or
 * a customer-key provider) and for anything the deployment catalog does not
 * list. Metrics only; never billing or routing authority.
 */
export function modelMetricProductId(
  settings: Settings,
  provider: string | undefined,
  model: string,
): string {
  if (provider?.startsWith("workspace-") || model.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)) {
    return "custom";
  }
  let cache = modelMetricProductIds.get(settings);
  if (!cache) {
    cache = new Map();
    modelMetricProductIds.set(settings, cache);
  }
  const cached = cache.get(model);
  if (cached !== undefined) return cached;
  let label = "custom";
  try {
    const canonical = canonicalizeConfiguredModelId(settings, model);
    if (configuredModels(settings).some((candidate) => candidate.id === canonical)) {
      label = canonical;
    }
  } catch {
    // An unreadable catalog leaves the call labelled `custom`.
  }
  if (cache.size < 256) cache.set(model, label);
  return label;
}
