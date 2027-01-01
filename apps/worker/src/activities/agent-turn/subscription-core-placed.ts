/**
 * The turn's shared-core placement with the provider that placed it (at most
 * one provider places a turn). Provider-neutral callers (checkpoints, the
 * between-calls revalidation) use this instead of a provider's field.
 */
import { CODEX_CORE_TURN_PROVIDER } from "./codex-core-capacity";
import type { CoreTurnPlacementProvider } from "./subscription-core-capacity";
import type { SubscriptionCorePlacedFields, SubscriptionCoreTurn } from "./turn-context";
import { XAI_CORE_TURN_PROVIDER } from "./xai-core";
import { CLAUDE_CORE_TURN_PROVIDER } from "./claude-core";
import { ANTIGRAVITY_CORE_TURN_PROVIDER } from "./antigravity-core";
import { CURSOR_CORE_TURN_PROVIDER } from "./cursor-core";

export function placedSubscriptionCore(
  providerTurn: SubscriptionCorePlacedFields,
): { core: SubscriptionCoreTurn; provider: CoreTurnPlacementProvider } | null {
  if (providerTurn.codexSubscriptionCore)
    return { core: providerTurn.codexSubscriptionCore, provider: CODEX_CORE_TURN_PROVIDER };
  if (providerTurn.xaiSubscriptionCore)
    return { core: providerTurn.xaiSubscriptionCore, provider: XAI_CORE_TURN_PROVIDER };
  if (providerTurn.claudeSubscriptionCore)
    return { core: providerTurn.claudeSubscriptionCore, provider: CLAUDE_CORE_TURN_PROVIDER };
  if (providerTurn.antigravitySubscriptionCore)
    return {
      core: providerTurn.antigravitySubscriptionCore,
      provider: ANTIGRAVITY_CORE_TURN_PROVIDER,
    };
  if (providerTurn.cursorSubscriptionCore)
    return { core: providerTurn.cursorSubscriptionCore, provider: CURSOR_CORE_TURN_PROVIDER };
  return null;
}

/**
 * Between model calls, once the previous response's history is durable: the
 * next request's reservation settles that response. The same reservation is
 * the check that the source is still connected (`admitCoreRequest`), so
 * nothing is read or written here.
 */
export function settleAnsweredWithNextSubscriptionRequest(
  providerTurn: SubscriptionCorePlacedFields,
): void {
  placedSubscriptionCore(providerTurn)?.core.requests?.settleAnsweredWithNextRequest();
}

/** That next request was stopped before its reservation: settle the response now. */
export async function settleAnsweredSubscriptionRequests(
  providerTurn: SubscriptionCorePlacedFields,
): Promise<void> {
  await placedSubscriptionCore(providerTurn)?.core.requests?.settleAnswered();
}

/**
 * Admit a model request and load its credential beside the admission instead
 * of after it. The request's reservation, its last step before the wire,
 * still decides whether the source and the lease hold. A refused request
 * waits for the load to end, so that none outlives the turn's lease.
 */
export async function admitWithSubscriptionCredential(
  providerTurn: SubscriptionCorePlacedFields,
  admit: () => Promise<void>,
): Promise<void> {
  const loaded = placedSubscriptionCore(providerTurn)?.core.loadNextCredential?.();
  try {
    await admit();
  } catch (error) {
    await loaded;
    throw error;
  }
}
