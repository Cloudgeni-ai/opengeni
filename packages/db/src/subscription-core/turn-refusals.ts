/**
 * What a turn's failure receipts (`subscription_turn_failures`) count. One row
 * holds every refusal of one turn by one connection: `refusals` in its evidence
 * (1 when absent), of which `capacityRefusals` said the account was out of
 * capacity. Only the others count toward a turn's failover bound.
 */
import { sql, type SQL } from "drizzle-orm";
import { rawRows, type Database } from "../database";
import {
  withSubscriptionCoreAcceptedTurn,
  type SubscriptionCoreAcceptedTurnIdentity,
} from "../subscription-core-placement-world";

/** The kinds that mean "this account is out of capacity", in every provider's vocabulary. */
const CAPACITY_REFUSAL_KINDS = ["rate_limited", "exhausted", "rate_limit", "quota"] as const;

export function isSubscriptionCapacityRefusal(kind: string): boolean {
  return (CAPACITY_REFUSAL_KINDS as readonly string[]).includes(kind);
}

export function subscriptionTurnRefusalsSql(table: string): SQL {
  return sql`coalesce((${sql.identifier(table)}.recovery_evidence->>'refusals')::integer, 1)`;
}

/** A receipt that does not count them apart is read from its latest kind. */
export function subscriptionTurnCapacityRefusalsSql(table: string): SQL {
  return sql`coalesce(
    (${sql.identifier(table)}.recovery_evidence->>'capacityRefusals')::integer,
    case when ${sql.identifier(table)}.failure_kind in (${sql.join(
      CAPACITY_REFUSAL_KINDS.map((kind) => sql`${kind}`),
      sql`, `,
    )}) then ${subscriptionTurnRefusalsSql(table)} else 0 end
  )`;
}

export function subscriptionTurnCountedRefusalsSql(table: string): SQL {
  return sql`(${subscriptionTurnRefusalsSql(table)} - ${subscriptionTurnCapacityRefusalsSql(table)})`;
}

/**
 * How many times one connection told this exact turn it was out of capacity.
 * More than once means placement chose it again, so the caller paces the next
 * attempt. Null when the turn is not visible.
 */
export async function countSubscriptionTurnCapacityRefusals(
  db: Database,
  identity: SubscriptionCoreAcceptedTurnIdentity,
  connectionId: string,
): Promise<number | null> {
  const access = await withSubscriptionCoreAcceptedTurn(db, identity, async (tx) => {
    const [row] = await rawRows<{ refusals: number | string }>(
      tx,
      sql`select ${subscriptionTurnCapacityRefusalsSql("subscription_turn_failures")} as refusals
      from subscription_turn_failures
      where account_id = ${identity.accountId}::uuid
        and workspace_id = ${identity.workspaceId}::uuid
        and session_id = ${identity.sessionId}::uuid
        and turn_id = ${identity.turnId}::uuid and connection_id = ${connectionId}::uuid`,
    );
    return Number(row?.refusals ?? 0);
  });
  return access.status === "completed" ? access.value : null;
}
