// Per-credential, per-model ChatGPT plan entitlement state.
//
// When a re-checked plan proves that the serving ChatGPT account no longer
// includes a model, the credential stays connected and healthy for every other
// model; only that (plan, model) pair leaves allocation. The exclusion is bound
// to the plan it was observed under, so any later plan observation (usage
// read, token refresh, reconnect) that reports a different plan retires it.
//
// An exclusion also expires: after CODEX_PLAN_ENTITLEMENT_EXCLUSION_TTL_MS the
// account may serve that model again, so one request re-probes it (the plan
// may have gained the model, or the original refusal was unrelated). The
// expired entry stays as evidence: if the same plan refuses the same model
// again, the re-check treats that as proven and excludes it again.

import { codexPlanKey } from "@opengeni/codex";

/** How long one proven refusal keeps an account out of allocation for a model. */
export const CODEX_PLAN_ENTITLEMENT_EXCLUSION_TTL_MS = 24 * 60 * 60 * 1000;

export type CodexPlanEntitlementExcludedModel = {
  /** Product model id (`codex/<slug>`). */
  modelId: string;
  /** When the refusal for this model was last proven under `planType`. */
  excludedAt: Date;
};

export type CodexPlanEntitlementExclusion = {
  /** Normalized plan key the refusals were observed under. */
  planType: string;
  models: CodexPlanEntitlementExcludedModel[];
};

type ExclusionAccount = {
  planType: string | null;
  planEntitlementExclusion?: CodexPlanEntitlementExclusion | null | undefined;
};

/** jsonb value for storage (ISO timestamps, stable model order). */
export function serializeCodexPlanEntitlementExclusion(exclusion: CodexPlanEntitlementExclusion): {
  planType: string;
  models: { modelId: string; excludedAt: string }[];
} {
  return {
    planType: exclusion.planType,
    models: [...exclusion.models]
      .sort((left, right) => left.modelId.localeCompare(right.modelId))
      .map((entry) => ({ modelId: entry.modelId, excludedAt: entry.excludedAt.toISOString() })),
  };
}

function exclusionEntry(
  account: ExclusionAccount,
  modelId: string | null | undefined,
): CodexPlanEntitlementExcludedModel | null {
  const exclusion = account.planEntitlementExclusion;
  if (!exclusion || !modelId) return null;
  if (exclusion.planType !== codexPlanKey(account.planType)) return null;
  return exclusion.models.find((entry) => entry.modelId === modelId) ?? null;
}

/** When one excluded model becomes eligible again for a single probe request. */
export function codexPlanExclusionExpiresAt(entry: CodexPlanEntitlementExcludedModel): Date {
  return new Date(entry.excludedAt.getTime() + CODEX_PLAN_ENTITLEMENT_EXCLUSION_TTL_MS);
}

/**
 * True when the credential's CURRENT plan is the plan a model refusal was
 * observed under, that refusal covered `modelId`, and it has not expired.
 */
export function codexPlanExcludesModel(
  account: ExclusionAccount,
  modelId: string | null | undefined,
  now: Date,
): boolean {
  const entry = exclusionEntry(account, modelId);
  return entry !== null && codexPlanExclusionExpiresAt(entry).getTime() > now.getTime();
}

/** Models the current plan excludes right now, for account projections. */
export function activeCodexPlanExclusions(
  account: ExclusionAccount,
  now: Date,
): { modelId: string; excludedAt: Date; expiresAt: Date }[] {
  const exclusion = account.planEntitlementExclusion;
  if (!exclusion || exclusion.planType !== codexPlanKey(account.planType)) return [];
  return exclusion.models
    .map((entry) => ({ ...entry, expiresAt: codexPlanExclusionExpiresAt(entry) }))
    .filter((entry) => entry.expiresAt.getTime() > now.getTime())
    .sort((left, right) => left.modelId.localeCompare(right.modelId));
}
