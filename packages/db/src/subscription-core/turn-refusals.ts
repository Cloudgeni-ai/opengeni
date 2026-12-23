/**
 * What a turn's failure receipts (`subscription_turn_failures`) count. One row
 * holds every refusal of one turn by one connection. Its evidence has:
 *
 * - `refusals`: all of them, over the turn's life (1 when absent). Earlier
 *   releases use this number as the turn's failover bound.
 * - `progress`: the turn's latest model response with output when the row was
 *   written (its event sequence, 0 for none). The two counts below belong to
 *   that point: once the model answers again, both start afresh.
 * - `counted`: the refusals that use up the failover bound.
 * - `capacityRefusals`: those that said the account was out of capacity. Each
 *   is counted at first, and excused once the account is known to be held back.
 */
import { modelCooldownUntil, quotaCapacity } from "@opengeni/subscriptions";
import { sql, type SQL } from "drizzle-orm";
import { rawRows, type Database } from "../database";
import {
  withSubscriptionCoreAcceptedTurn,
  type SubscriptionCoreAcceptedTurnIdentity,
} from "../subscription-core-placement-world";
import { decodeSubscriptionQuota } from "./quota-codec";

/** The kinds that mean "this account is out of capacity", in every provider's vocabulary. */
const CAPACITY_REFUSAL_KINDS = ["rate_limited", "exhausted", "rate_limit", "quota"] as const;

export function isSubscriptionCapacityRefusal(kind: string): boolean {
  return (CAPACITY_REFUSAL_KINDS as readonly string[]).includes(kind);
}

const receipt = sql.identifier("subscription_turn_failures");

type TurnRef = { workspaceId: string; turnId: string };

/** The sequence of the turn's latest model response with output, or 0. */
export function turnModelProgressSql(turn: TurnRef): SQL {
  return sql`coalesce((
    select max(progress_event.sequence) from session_events progress_event
    where progress_event.workspace_id = ${turn.workspaceId}::uuid
      and progress_event.turn_id = ${turn.turnId}::uuid
      and progress_event.type = 'agent.model.request'
      and progress_event.turn_association = 'current'
      and progress_event.payload->>'phase' = 'completed'
      and progress_event.payload->>'meaningfulOutput' = 'true'
  ), 0)`;
}

/** Whether the receipt's counts still belong to the turn's latest progress. */
function currentSql(turn: TurnRef): SQL {
  return sql`(${receipt}.recovery_evidence->>'progress')::bigint >= ${turnModelProgressSql(turn)}`;
}

const isCapacityKindSql = sql`${receipt}.failure_kind in (${sql.join(
  CAPACITY_REFUSAL_KINDS.map((kind) => sql`${kind}`),
  sql`, `,
)})`;
const allRefusalsSql = sql`coalesce((${receipt}.recovery_evidence->>'refusals')::integer, 1)`;

/** A receipt of an earlier release has no counts: its latest kind speaks for all of them. */
function countSql(turn: TurnRef, key: "counted" | "capacityRefusals"): SQL {
  const legacy =
    key === "counted"
      ? sql`case when ${isCapacityKindSql} then 0 else ${allRefusalsSql} end`
      : sql`case when ${isCapacityKindSql} then ${allRefusalsSql} else 0 end`;
  return sql`case
    when not ${receipt}.recovery_evidence ? 'progress' then ${legacy}
    when ${currentSql(turn)} then (${receipt}.recovery_evidence->>${key}::text)::integer
    else 0 end`;
}

/** A receipt's refusals that count toward the turn's failover bound. */
export function countedSubscriptionTurnRefusalsSql(turn: TurnRef): SQL {
  return countSql(turn, "counted");
}

/** The evidence of a turn's first refusal by a connection. */
export function firstTurnRefusalEvidenceSql(turn: TurnRef, kind: string): SQL {
  return sql`jsonb_build_object('progress', ${turnModelProgressSql(turn)}, 'counted', 1,
    'capacityRefusals', ${isSubscriptionCapacityRefusal(kind) ? 1 : 0}::integer)`;
}

/** The evidence of one more refusal by the same connection. */
export function nextTurnRefusalEvidenceSql(turn: TurnRef, kind: string): SQL {
  return sql`jsonb_build_object('refusals', ${allRefusalsSql} + 1,
    'progress', ${turnModelProgressSql(turn)},
    'counted', ${countSql(turn, "counted")} + 1,
    'capacityRefusals', ${countSql(turn, "capacityRefusals")}
      + ${isSubscriptionCapacityRefusal(kind) ? 1 : 0}::integer)`;
}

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
  identity: SubscriptionCoreAcceptedTurnIdentity,
  connectionId: string,
  modelId: string | undefined,
  now: number = Date.now(),
): Promise<{ heldBack: boolean; repeats: number } | null> {
  const access = await withSubscriptionCoreAcceptedTurn(db, identity, async (tx) => {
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
