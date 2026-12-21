/**
 * Google Antigravity subscription model ids.
 *
 * One Gemini family is one model, `antigravity/<family>` (for example
 * `antigravity/gemini-4-neon`), and its thinking level is the reasoning
 * effort. Earlier releases offered each level as its own model,
 * `antigravity/<family>-<level>`; those ids stay accepted forever and name
 * the family's model, so a model list, allowlist or comparison that holds an
 * older id still matches the model.
 *
 * Pure and dependency-free so the API, worker, SDK, React package and web
 * app share it.
 */

export const ANTIGRAVITY_SUBSCRIPTION_MODEL_PREFIX = "antigravity/" as const;

const LEVELED_MODEL_ID = /^antigravity\/(.+)-(?:low|medium|high|xhigh)$/u;

/** Whether a model id is a Google Antigravity subscription model id in any form. */
export function isAntigravitySubscriptionModelId(modelId: string): boolean {
  return (
    modelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_PREFIX) &&
    modelId.length > ANTIGRAVITY_SUBSCRIPTION_MODEL_PREFIX.length
  );
}

/** The family's `antigravity/<family>` id for an older per-level id, else the id unchanged. */
export function canonicalAntigravitySubscriptionModelId(modelId: string): string {
  const match = LEVELED_MODEL_ID.exec(modelId);
  return match ? `${ANTIGRAVITY_SUBSCRIPTION_MODEL_PREFIX}${match[1]!}` : modelId;
}
