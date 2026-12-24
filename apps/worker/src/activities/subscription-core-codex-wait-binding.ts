import {
  armSubscriptionCoreCodexCapacityWait,
  evaluateSubscriptionCoreCodexPlacement,
  getSubscriptionCoreCodexCapacityWaitById,
  readSubscriptionCoreCodexTurnModel,
  reconcileSubscriptionCoreCodexCapacityWait,
  recoverSubscriptionCoreCodexConnectionHealth,
  wakeSubscriptionCoreCodexCapacityWaiters,
  type Database,
  type SubscriptionCoreCodexWakeScope,
  type SubscriptionCoreCodexPlacementEvaluation,
  type SubscriptionCoreTurnIdentity,
  type SubscriptionCoreWaiterProvider,
} from "@opengeni/db";
import type { Settings } from "@opengeni/config";
import { refreshCoreCodexModelEntitlements } from "@opengeni/core";
import { refreshExhaustedCodexCoreQuota } from "./subscription-core-codex-quota";
import type { SubscriptionCoreCodexCapacityWait } from "@opengeni/db";

export type CoreWaitBinding = CapacityWaitStore & {
  provider: SubscriptionCoreWaiterProvider;
  /** A model unconfigured while the turn waited must not leave a permanent waiter. */
  acceptsModel?: (settings: Settings, modelId: string) => boolean;
  readTurnModel: typeof readSubscriptionCoreCodexTurnModel;
  recoverHealth: (db: Database, identity: SubscriptionCoreTurnIdentity) => Promise<number>;
  evaluatePlacement: (
    db: Database,
    request: {
      identity: SubscriptionCoreTurnIdentity;
      productModelId: string;
      reasoningLevel: string;
    },
  ) => Promise<SubscriptionCoreCodexPlacementEvaluation>;
  wakeWaiters: (
    db: Database,
    input: { accountId: string; reason: string; workspaceIds?: readonly string[] },
  ) => Promise<SubscriptionCoreCodexWakeScope[]>;
  /**
   * Re-read the provider's usage before a timed or woken reconcile evaluates
   * placement, for a provider whose usage read can end an exhaustion before
   * its stored reset (its waiters then recheck on a bounded backoff), under
   * the parked turn's exact accepted identity (the same read placement
   * evaluation uses; never called without one), and refresh any other
   * placement input the resumed turn refreshes before it places, so the
   * reconcile resumes the turn only when the turn's own placement would run.
   * Best effort: a failure leaves the stored state, and placement decides.
   */
  refreshBeforeReconcile?: (
    services: { db: Database; settings: Settings },
    turn: SubscriptionCoreTurnIdentity,
  ) => Promise<void>;
};

/** Codex's binding (each call resolves the Codex-named entry point at call time). */
export const CODEX_CORE_WAIT_BINDING: CoreWaitBinding = {
  provider: "codex",
  arm: (db, input) => armSubscriptionCoreCodexCapacityWait(db, input),
  getWaiterById: (db, input) => getSubscriptionCoreCodexCapacityWaitById(db, input),
  readTurnModel: (db, input) => readSubscriptionCoreCodexTurnModel(db, input),
  recoverHealth: (db, identity) => recoverSubscriptionCoreCodexConnectionHealth(db, identity),
  evaluatePlacement: (db, request) => evaluateSubscriptionCoreCodexPlacement(db, request),
  wakeWaiters: (db, input) => wakeSubscriptionCoreCodexCapacityWaiters(db, input),
  reconcileWaiter: (db, input) => reconcileSubscriptionCoreCodexCapacityWait(db, input),
  // OpenAI can reset a Codex limit before the reset it reported, so a parked
  // turn re-reads `/wham/usage` (rate-limited per connection) at each bounded
  // recheck instead of sleeping until a stale reset. It then reads the
  // accounts' live model lists exactly as the resumed turn will before it
  // places (`beforePlacement`): placement reads an expired list as "may
  // serve this model", so without this read the reconcile would judge a
  // different pool than the turn. It would resume the turn onto an account
  // whose list lacks the model (the turn parks again at once) and quote the
  // reset of an account that cannot serve the model at all.
  refreshBeforeReconcile: async ({ db, settings }, turn) => {
    await refreshExhaustedCodexCoreQuota({
      db,
      settings,
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      personalTurn: turn,
    }).catch(() => undefined);
    await refreshCoreCodexModelEntitlements(db, settings, {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      subjectId: turn.initiatingHumanSubjectId,
    });
  },
};

/** One provider's database entry points for its core waiters. */
export type CapacityWaitStore = {
  arm: typeof armSubscriptionCoreCodexCapacityWait;
  getWaiterById: (
    db: Database,
    input: { workspaceId: string; sessionId: string; waiterId: string },
  ) => Promise<SubscriptionCoreCodexCapacityWait | null>;
  reconcileWaiter: typeof reconcileSubscriptionCoreCodexCapacityWait;
};
