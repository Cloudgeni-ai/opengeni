import type { Database } from "../database";
import { enqueueSessionWorkflowWakeInTransaction } from "../sessions/workflow-wakes";
import type { SubscriptionCoreCodexWake } from "../subscription-core-codex-compat";
import { SUBSCRIPTION_CORE_CODEX_PROVIDER } from "../subscription-core-codex-provider";
import type { SubscriptionCoreWake } from "../subscription-core/administration";
import type { SubscriptionCoreProviderWake } from "../subscription-core/session-choice";
import { wakeSubscriptionCoreCapacityWaiters } from "../subscription-core/waiters";

/**
 * Deliver a core Codex wake after the mutation that caused it committed.
 * Codex's binding of the provider-neutral `deliverSubscriptionCoreWake`.
 */
export async function deliverSubscriptionCoreCodexWake(
  db: Database,
  wake: SubscriptionCoreCodexWake | null,
): Promise<void> {
  await deliverSubscriptionCoreWake(db, SUBSCRIPTION_CORE_CODEX_PROVIDER, wake, "Codex");
}

/**
 * Deliver a core wake of one provider after the mutation that caused it
 * committed. A failed wake never fails the committed change: every core
 * waiter also has its own bounded recheck, so the change is observed at the
 * latest then. The failure is logged (identifiers and error class only).
 */
export async function deliverSubscriptionCoreWake(
  db: Database,
  provider: string,
  wake: SubscriptionCoreWake | null,
  /** The provider's display name in the log line. */
  label: string = provider,
): Promise<void> {
  if (!wake) return;
  try {
    await wakeSubscriptionCoreCapacityWaiters(
      db,
      provider,
      {
        accountId: wake.accountId,
        reason: wake.reason,
        ...(wake.workspaceIds ? { workspaceIds: wake.workspaceIds } : {}),
        ...(wake.sessionIds ? { sessionIds: wake.sessionIds } : {}),
        ...(wake.ownerMembershipId ? { ownerMembershipId: wake.ownerMembershipId } : {}),
      },
      enqueueSessionWorkflowWakeInTransaction,
    );
  } catch (error) {
    // Bounded waiter recheck is the backstop (see above).
    console.warn(`core ${label} wake delivery failed; waiters recheck on their own timer`, {
      accountId: wake.accountId,
      reason: wake.reason,
      workspaceIds: wake.workspaceIds ?? null,
      sessionIds: wake.sessionIds ?? null,
      ownerMembershipId: wake.ownerMembershipId ?? null,
      error: error instanceof Error ? error.name : typeof error,
      code:
        (error as { code?: unknown } | null)?.code ??
        (error as { cause?: { code?: unknown } } | null)?.cause?.code ??
        null,
    });
  }
}

/**
 * Deliver a committed capacity change to one provider's core waiters (the
 * provider-neutral form of `deliverSubscriptionCoreCodexWake`, for the
 * providers that have no own wake binding), through
 * `deliverSubscriptionCoreWake`. Never fails the committed change: every core
 * waiter has its own bounded recheck.
 */
export async function deliverSubscriptionCoreProviderWake(
  db: Database,
  provider: import("@opengeni/subscriptions").ProviderId,
  wake: { accountId: string; reason: string; workspaceIds?: readonly string[] },
): Promise<void> {
  await deliverSubscriptionCoreWake(db, provider, wake);
}

/**
 * Deliver the provider wakes of a committed session account choice or
 * preference change (any registered provider), each through
 * `deliverSubscriptionCoreWake`. A failed wake never fails the committed
 * change: every core waiter also has its own bounded recheck.
 */
export async function deliverSubscriptionCoreProviderWakes(
  db: Database,
  wakes: readonly SubscriptionCoreProviderWake[],
): Promise<void> {
  for (const { provider, ...wake } of wakes) {
    await deliverSubscriptionCoreWake(db, provider, wake);
  }
}
