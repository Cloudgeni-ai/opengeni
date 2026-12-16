import {
  armSubscriptionCoreCapacityWait,
  getSubscriptionCoreCapacityWaitById,
  readSubscriptionCoreTurnModel,
  reconcileSubscriptionCoreCapacityWait,
  subscriptionCoreProvider,
  subscriptionCoreProviderIds,
  subscriptionCoreTurns,
  wakeSubscriptionCoreProviderCapacityWaiters,
} from "@opengeni/db";
import { CODEX_CORE_WAIT_BINDING, type CoreWaitBinding } from "./subscription-core-codex-waits";
import { CLAUDE_CORE_WAIT_BINDING } from "./subscription-core-claude-waits";
import { XAI_CORE_WAIT_BINDING } from "./subscription-core-xai-waits";

// Reconnect and cooldown expiry use the ordinary durable waiter. This provider
// has no out-of-band quota probe: a recheck must never spend model capacity.
export const ANTIGRAVITY_CORE_WAIT_BINDING: CoreWaitBinding = {
  provider: "antigravity",
  acceptsModel: (settings, modelId) =>
    settings.antigravitySubscriptionEnabled &&
    settings.antigravitySubscriptionModels.some((slug) => `antigravity/${slug}` === modelId),
  arm: (db, input) => armSubscriptionCoreCapacityWait(db, "antigravity", input),
  getWaiterById: async (db, input) => {
    const waiter = await getSubscriptionCoreCapacityWaitById(db, input);
    return waiter?.provider === "antigravity" ? waiter : null;
  },
  readTurnModel: (db, input) => readSubscriptionCoreTurnModel(db, input),
  recoverHealth: (db, identity) =>
    subscriptionCoreTurns(
      subscriptionCoreProvider("antigravity"),
    ).recoverSubscriptionCoreConnectionHealth(db, identity),
  evaluatePlacement: (db, request) =>
    subscriptionCoreTurns(
      subscriptionCoreProvider("antigravity"),
    ).evaluateSubscriptionCorePlacement(db, request),
  wakeWaiters: (db, input) => wakeSubscriptionCoreProviderCapacityWaiters(db, "antigravity", input),
  reconcileWaiter: (db, input) =>
    reconcileSubscriptionCoreCapacityWait(db, { ...input, provider: "antigravity" }),
};

/** Control-worker adapters only; never import the turn runtime to wake work. */
export function subscriptionCoreWaitBindings(): CoreWaitBinding[] {
  const registered = new Set(subscriptionCoreProviderIds());
  return [
    CODEX_CORE_WAIT_BINDING,
    CLAUDE_CORE_WAIT_BINDING,
    XAI_CORE_WAIT_BINDING,
    ANTIGRAVITY_CORE_WAIT_BINDING,
  ].filter((binding) => registered.has(binding.provider));
}
