import { modelCooldownUntil, quotaCapacity } from "@opengeni/subscriptions";
import { sql } from "drizzle-orm";
import { rawRows, type Database } from "../database";
import { withSubscriptionCoreAcceptedTurn } from "../subscription-core-placement-world";
import type { SubscriptionCoreProvider } from "./provider";
import { decodeSubscriptionQuota } from "./quota-codec";
import { countSql } from "./turn-refusals";
import { subscriptionCoreTurns, type SubscriptionCoreTurnIdentity } from "./turns";

/**
 * Settle a refusal just recorded that said the connection is out of capacity.
 * It stops counting toward the failover bound only when the connection's
 * stored health now keeps placement away from it, for the whole account or for
 * this model. An account that would be chosen again at once stays counted, so
 * it can't refuse one turn forever.
 *
 * `repeats` is how often the connection said so since the model last answered,
 * for the pause before the next attempt. Null when the turn is not visible.
 */
export async function settleSubscriptionTurnCapacityRefusal(
  db: Database,
  provider: SubscriptionCoreProvider,
  identity: SubscriptionCoreTurnIdentity,
  connectionId: string,
  modelId: string | undefined,
  now: number = Date.now(),
): Promise<{ heldBack: boolean; repeats: number } | null> {
  const access = await withSubscriptionCoreAcceptedTurn(db, identity, async (tx) => {
    // Without it a personal account's health reads as missing, so each of its
    // refusals would count.
    await subscriptionCoreTurns(provider).authorizeSubscriptionCoreFrozenPersonal(tx, identity);
    const [row] = await rawRows<Parameters<typeof decodeSubscriptionQuota>[0]>(
      tx,
      sql`select quota, revision as quota_revision,
        observed_refresh_generation as quota_observed_refresh_generation,
        updated_at as quota_updated_at
      from subscription_connection_quota
      where account_id = ${identity.accountId}::uuid and connection_id = ${connectionId}::uuid`,
    );
    const quota = row ? decodeSubscriptionQuota(row) : null;
    const heldBack =
      quotaCapacity(quota, now).kind === "exhausted" ||
      (modelId !== undefined && modelCooldownUntil(quota, modelId, now) !== null);
    const [settled] = await rawRows<{ repeats: number | string }>(
      tx,
      sql`update subscription_turn_failures
      set recovery_evidence = recovery_evidence || jsonb_build_object('counted',
        greatest(${countSql(identity, "counted")} - ${heldBack ? 1 : 0}::integer, 0))
      where account_id = ${identity.accountId}::uuid
        and workspace_id = ${identity.workspaceId}::uuid
        and session_id = ${identity.sessionId}::uuid
        and turn_id = ${identity.turnId}::uuid and connection_id = ${connectionId}::uuid
      returning ${countSql(identity, "capacityRefusals")} as repeats`,
    );
    return settled ? { heldBack, repeats: Number(settled.repeats) } : null;
  });
  return access.status === "completed" ? access.value : null;
}
