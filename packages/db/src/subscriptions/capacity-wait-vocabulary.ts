import type { SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES } from "../codex-capacity-recovery";

// ---------------------------------------------------------------------------
// Durable Codex capacity waits on the shared subscription core (M3 PR 2a).
//
// The waiter row lives in subscription_capacity_waiters (one per session) and
// exists only while the blocked turn waits: resuming or superseding deletes
// it, so a stale timer or signal carrying an older waiter id finds nothing.
// Workflow activity names, signal names and argument shapes are unchanged:
// a core waiter is addressed by the same { waiterId, generation, nextCheckAt,
// wakeRevision } reference as a legacy Codex waiter, and the activities look
// the waiter id up in the core table first, then in the legacy table.
//
// The state machine is provider-neutral (SuperGrok track X1b): the waiter's
// `provider` selects only the session-event vocabulary below, which keeps
// each provider's shipped event types, reasons and codes. The Codex-named
// entry points are Codex's bindings and are unchanged.
// ---------------------------------------------------------------------------

/**
 * A provider whose chat turns park on the shared core waiter. Derived from
 * the exhausted-code table, so a waiter provider cannot exist (nor get a wait
 * vocabulary) without the terminal code that human Retry replenishes.
 */
export type SubscriptionCoreWaiterProvider = keyof typeof SUBSCRIPTION_CORE_WAIT_EXHAUSTED_CODES;

export type CapacityWaiterProvider = SubscriptionCoreWaiterProvider | "api_key";

/**
 * The session-event vocabulary of one provider's core waiter. Codex keeps
 * the names its core waiter shipped with (M3); SuperGrok and Claude keep the
 * names of their legacy waiters, so a wait reads the same before and after
 * the provider's cutover.
 */
type SubscriptionCoreWaitVocabulary = {
  /** Product name in internal error texts. */
  label: string;
  waitingEventType: "codex.capacity.waiting" | "turn.capacity_waiting";
  /** Payload fields that name the wait's recovery (and the provider, when the type does not). */
  waitingPayload: Record<string, unknown>;
  /** `session.status.changed` reason while waiting and when resuming. */
  statusReason: string;
  /** Why pending tool calls close when the turn parks. */
  closeToolsReason: string;
  resumedEvent: (waiter: SubscriptionCoreCodexCapacityWait) => {
    type: "codex.capacity.resumed" | "turn.recovery.requested";
    payload: Record<string, unknown>;
  };
  supersededEvent: (
    waiter: SubscriptionCoreCodexCapacityWait,
    reason: string,
  ) => { type: "codex.capacity.superseded" | "turn.superseded"; payload: Record<string, unknown> };
  /** `session_turns.cancelled_by` of a superseded blocked turn. */
  cancelledBy: string;
  /**
   * The provider's usage read can end a quota exhaustion before its stored
   * reset (its adapter's `usageReadEndsQuotaExhaustion`; a test keeps the two
   * equal), so a waiter rechecks on the bounded backoff, capped at the reset,
   * instead of sleeping until the reset.
   */
  recheckBeforeReset: boolean;
};

export const SUBSCRIPTION_CORE_WAIT_VOCABULARY: {
  [P in CapacityWaiterProvider]: SubscriptionCoreWaitVocabulary;
} = {
  codex: {
    label: "Codex",
    waitingEventType: "codex.capacity.waiting",
    waitingPayload: { recovery: "codex_capacity", retryable: true, rotated: true },
    statusReason: "codex_capacity",
    closeToolsReason: "codex_capacity_wait",
    resumedEvent: (waiter) => ({
      type: "codex.capacity.resumed",
      payload: {
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        wakeRevision: waiter.wakeRevision,
        goalId: waiter.goalId,
        goalVersion: waiter.goalVersion,
        blockedTurnGeneration: waiter.blockedTurnGeneration,
        policyHash: null,
        diagnostic: null,
      },
    }),
    supersededEvent: (waiter, reason) => ({
      type: "codex.capacity.superseded",
      payload: { waiterId: waiter.waiterId, generation: waiter.generation, reason },
    }),
    cancelledBy: "codex_capacity_reconcile",
    recheckBeforeReset: true,
  },
  xai: {
    label: "SuperGrok",
    waitingEventType: "turn.capacity_waiting",
    waitingPayload: {
      provider: "supergrok-subscription",
      recovery: "provider_capacity",
      retryable: true,
    },
    statusReason: "xai_capacity",
    closeToolsReason: "xai_capacity_wait",
    resumedEvent: (waiter) => ({
      type: "turn.recovery.requested",
      payload: {
        reason: "xai_capacity_available",
        provider: "supergrok-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        wakeRevision: waiter.wakeRevision,
      },
    }),
    supersededEvent: (waiter, reason) => ({
      type: "turn.superseded",
      payload: {
        provider: "supergrok-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        reason,
      },
    }),
    cancelledBy: "xai_capacity_reconcile",
    recheckBeforeReset: true,
  },
  // Claude keeps the names of its legacy waiter (Claude track C1b).
  claude: {
    label: "Claude",
    waitingEventType: "turn.capacity_waiting",
    waitingPayload: {
      provider: "claude-subscription",
      recovery: "provider_capacity",
      retryable: true,
    },
    statusReason: "claude_capacity",
    closeToolsReason: "claude_capacity_wait",
    resumedEvent: (waiter) => ({
      type: "turn.recovery.requested",
      payload: {
        reason: "claude_capacity_available",
        provider: "claude-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        wakeRevision: waiter.wakeRevision,
      },
    }),
    supersededEvent: (waiter, reason) => ({
      type: "turn.superseded",
      payload: {
        provider: "claude-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        reason,
      },
    }),
    cancelledBy: "claude_capacity_reconcile",
    // Anthropic can reset a plan limit before the reset a refused request
    // reported, and Claude's usage read ends the stored exhaustion and model
    // cooldowns then, so its waiter rechecks on the bounded backoff.
    recheckBeforeReset: true,
  },
  antigravity: {
    label: "Antigravity",
    waitingEventType: "turn.capacity_waiting",
    waitingPayload: {
      provider: "antigravity-subscription",
      recovery: "provider_capacity",
      retryable: true,
    },
    statusReason: "antigravity_capacity",
    closeToolsReason: "antigravity_capacity_wait",
    resumedEvent: (waiter) => ({
      type: "turn.recovery.requested",
      payload: {
        reason: "antigravity_capacity_available",
        provider: "antigravity-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        wakeRevision: waiter.wakeRevision,
      },
    }),
    supersededEvent: (waiter, reason) => ({
      type: "turn.superseded",
      payload: {
        provider: "antigravity-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        reason,
      },
    }),
    cancelledBy: "antigravity_capacity_reconcile",
    recheckBeforeReset: false,
  },
  cursor: {
    label: "Cursor",
    waitingEventType: "turn.capacity_waiting",
    waitingPayload: {
      provider: "cursor-subscription",
      recovery: "provider_capacity",
      retryable: true,
    },
    statusReason: "cursor_capacity",
    closeToolsReason: "cursor_capacity_wait",
    resumedEvent: (waiter) => ({
      type: "turn.recovery.requested",
      payload: {
        reason: "cursor_capacity_available",
        provider: "cursor-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        wakeRevision: waiter.wakeRevision,
      },
    }),
    supersededEvent: (waiter, reason) => ({
      type: "turn.superseded",
      payload: {
        provider: "cursor-subscription",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        reason,
      },
    }),
    cancelledBy: "cursor_capacity_reconcile",
    recheckBeforeReset: false,
  },
  api_key: {
    label: "API key",
    waitingEventType: "turn.capacity_waiting",
    waitingPayload: { recovery: "provider_capacity", retryable: true },
    statusReason: "api_key_credits_exhausted",
    closeToolsReason: "provider_capacity_wait",
    resumedEvent: (waiter) => ({
      type: "turn.recovery.requested",
      payload: {
        reason: "api_key_credits_recheck",
        waiterId: waiter.waiterId,
        generation: waiter.generation,
        wakeRevision: waiter.wakeRevision,
      },
    }),
    supersededEvent: (waiter, reason) => ({
      type: "turn.superseded",
      payload: { waiterId: waiter.waiterId, generation: waiter.generation, reason },
    }),
    cancelledBy: "api_key_capacity_reconcile",
    recheckBeforeReset: false,
  },
};

/** Whether a provider's core waiter rechecks before its stored reset (see the vocabulary). */
export function subscriptionCoreWaiterRechecksBeforeReset(
  provider: SubscriptionCoreWaiterProvider,
): boolean {
  return subscriptionCoreWaitVocabulary(provider).recheckBeforeReset;
}

export function subscriptionCoreWaitVocabulary(provider: string): SubscriptionCoreWaitVocabulary {
  const vocabulary = SUBSCRIPTION_CORE_WAIT_VOCABULARY[provider as CapacityWaiterProvider];
  if (!vocabulary) throw new Error("Core capacity waiter has an unsupported provider");
  return vocabulary;
}

export type SubscriptionCoreCodexCapacityWait = {
  waiterId: string;
  /** The provider whose turn waits (the Codex-named readers return only Codex rows). */
  provider: CapacityWaiterProvider;
  /** Fresh evaluation hints only; null denotes a legacy home-only waiter. */
  candidateProviders: string[] | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  blockedTurnId: string;
  blockedTurnGeneration: number | null;
  generation: number;
  wakeRevision: number;
  observedWakeRevision: number;
  waitReason: string;
  resetKind: string | null;
  refreshAttempt: number;
  earliestResetAt: Date | null;
  nextCheckAt: Date;
  goalId: string | null;
  goalVersion: number | null;
  lastWakeReason: string | null;
  /**
   * False when the row no longer belongs to the session's active turn in
   * `waiting_capacity` (a Steer, Cancel or other transition left it behind).
   * Only lookups compute it; rows returned by arm/reconcile are live.
   */
  blockedTurnLive?: boolean;
  /**
   * Whether the blocked turn carries a release-line ticket marker for this
   * wait's blocked generation (its standing in the pool's line is worth
   * reading; a marker an earlier release left behind is not). Only the
   * waiter's own by-id lookup computes it.
   */
  blockedTurnHoldsReleaseTicket?: boolean;
  /** When the row last changed. Only lookups carry it. */
  updatedAt?: Date;
};
