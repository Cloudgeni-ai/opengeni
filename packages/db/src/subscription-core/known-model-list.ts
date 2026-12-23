import { modelServiceTierCatalogEntry, type TurnExecutionPolicyV1 } from "@opengeni/contracts";

/**
 * An account's list of models is current for a minute
 * (`SUBSCRIPTION_MODEL_CATALOG_TTL_MS`). Plans change rarely, so a list that is
 * due but no older than this still proves that the account offers a model it
 * names. It never proves that the account lacks one: a model may be new. An
 * account that lost a model since then refuses the request, and that refusal
 * moves the turn as it always has.
 */
export const SUBSCRIPTION_MODEL_CATALOG_KNOWN_MODEL_MS = 60 * 60_000;

/** The list entries an account must offer to run a turn: its model, and the Ultrafast tier. */
export function subscriptionTurnCatalogEntries(
  policy: Pick<TurnExecutionPolicyV1, "upstreamModelId" | "latencyMode">,
): string[] {
  return policy.latencyMode === "ultrafast"
    ? [policy.upstreamModelId, modelServiceTierCatalogEntry(policy.upstreamModelId, "ultrafast")]
    : [policy.upstreamModelId];
}

/** Whether an account's latest list, read under its current credential, names every entry. */
export function subscriptionModelListNames(
  list: { slugs: readonly string[]; observedAt: number } | null | undefined,
  entries: readonly string[],
  now: number,
): boolean {
  return (
    list != null &&
    list.observedAt <= now &&
    now - list.observedAt < SUBSCRIPTION_MODEL_CATALOG_KNOWN_MODEL_MS &&
    entries.every((entry) => list.slugs.includes(entry))
  );
}
