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
 * - `capacityRefusals`: those that said the account was out of capacity or
 *   lacks the model. Each is counted at first, and excused once the account is
 *   known to be held back.
 */
import { sql, type SQL } from "drizzle-orm";

/**
 * The kinds that mean "this account cannot serve the model now", in every
 * provider's vocabulary: it is out of capacity, or its plan lacks the model.
 */
const CAPACITY_REFUSAL_KINDS = [
  "rate_limited",
  "exhausted",
  "rate_limit",
  "quota",
  "entitlement_missing",
] as const;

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
export function countSql(turn: TurnRef, key: "counted" | "capacityRefusals"): SQL {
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
