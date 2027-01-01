import {
  antigravitySubscriptionOffersModel,
  cursorSubscriptionOffersModel,
  type Settings,
} from "@opengeni/config";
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
import {
  CODEX_CORE_WAIT_BINDING,
  type CoreWaitBinding,
} from "./subscription-core-codex-wait-binding";
import { CLAUDE_CORE_WAIT_BINDING } from "./subscription-core-claude-waits";
import { XAI_CORE_WAIT_BINDING } from "./subscription-core-xai-waits";

// Reconnect and cooldown expiry use the ordinary durable waiter. These providers
// have no out-of-band quota probe: a recheck must never spend model capacity.
const personalWaitBinding = (
  provider: "antigravity" | "cursor",
  acceptsModel: (settings: Settings, modelId: string) => boolean,
): CoreWaitBinding => ({
  provider,
  acceptsModel,
  arm: (db, input) => armSubscriptionCoreCapacityWait(db, provider, input),
  getWaiterById: async (db, input) => {
    const waiter = await getSubscriptionCoreCapacityWaitById(db, input);
    return waiter?.provider === provider ? waiter : null;
  },
  readTurnModel: (db, input) => readSubscriptionCoreTurnModel(db, input),
  recoverHealth: (db, identity) =>
    subscriptionCoreTurns(
      subscriptionCoreProvider(provider),
    ).recoverSubscriptionCoreConnectionHealth(db, identity),
  evaluatePlacement: (db, request) =>
    subscriptionCoreTurns(subscriptionCoreProvider(provider)).evaluateSubscriptionCorePlacement(
      db,
      request,
    ),
  wakeWaiters: (db, input) => wakeSubscriptionCoreProviderCapacityWaiters(db, provider, input),
  reconcileWaiter: (db, input) => reconcileSubscriptionCoreCapacityWait(db, { ...input, provider }),
});
export const ANTIGRAVITY_CORE_WAIT_BINDING = personalWaitBinding(
  "antigravity",
  antigravitySubscriptionOffersModel,
);
export const CURSOR_CORE_WAIT_BINDING = personalWaitBinding(
  "cursor",
  cursorSubscriptionOffersModel,
);

/** Control-worker adapters only; never import the turn runtime to wake work. */
export function subscriptionCoreWaitBindings(): CoreWaitBinding[] {
  const registered = new Set(subscriptionCoreProviderIds());
  return [
    CODEX_CORE_WAIT_BINDING,
    CLAUDE_CORE_WAIT_BINDING,
    XAI_CORE_WAIT_BINDING,
    ANTIGRAVITY_CORE_WAIT_BINDING,
    CURSOR_CORE_WAIT_BINDING,
  ].filter((binding) => registered.has(binding.provider));
}
