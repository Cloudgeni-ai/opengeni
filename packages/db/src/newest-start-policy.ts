import { and, eq, sql } from "drizzle-orm";
import type { Database } from "./database";
import { anyOf } from "./sql-arrays";
import * as schema from "./schema";

/**
 * The effective model policy of each session whose newest start decides it,
 * with `settled` false for the rest.
 *
 * The full rule (`effectiveSessionPolicyQuery`) has to say what happens when
 * the newest start does not count: an automated run after an explicit settings
 * write, a message accepted before that write, a turn that is gone. Those
 * branches are rarely run and always planned: with the row security of every
 * table they name, about 25 ms of planning for a read of 0.1 ms, on each of the
 * first runs of every connection. This statement asks only about the newest
 * start and plans in about a third of that.
 *
 * It is settled when that start's turn is eligible, or when nothing started
 * after the last settings write. Both are what the full rule answers, from one
 * snapshot of the session row and its events.
 */
export function newestStartPolicyQuery(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
) {
  const boundary = sql`(
    select coalesce(max(written.sequence), -1) as sequence from ${schema.sessionEvents} written
    where written.workspace_id = ${workspaceId}
      and written.session_id = ${schema.sessions.id}
      and written.type = 'session.model_settings.updated'
  ) boundary`;
  const newest = sql`(
    select started.turn_id, started.sequence from ${schema.sessionEvents} started
    where started.workspace_id = ${workspaceId}
      and started.session_id = ${schema.sessions.id}
      and started.type = 'turn.started'
      and started.sequence > boundary.sequence
    order by started.sequence desc
    limit 1
  ) newest`;
  // The turn is read by id; `is not distinct from` keeps the session out of the
  // index choice (see startedSessionTurnQuery).
  const latest = sql`(
    select candidate.id, candidate.model, candidate.reasoning_effort, candidate.latency_mode
    from ${schema.sessionTurns} candidate
    where candidate.workspace_id = ${workspaceId}
      and candidate.id = newest.turn_id
      and candidate.session_id is not distinct from ${schema.sessions.id}
      and (boundary.sequence < 0 or (candidate.source in ('user', 'api') and coalesce((
        select min(accepted.sequence) from ${schema.sessionEvents} accepted
        where accepted.workspace_id = ${workspaceId}
          and accepted.session_id = ${schema.sessions.id}
          and accepted.turn_id = candidate.id
          and accepted.type = 'turn.queued'
      ), 0) > boundary.sequence))
    limit 1
  ) "latest_started_policy"`;
  return db
    .select({
      id: schema.sessions.id,
      settled: sql<boolean>`"latest_started_policy".id is not null or newest.sequence is null`,
      model: sql<string>`coalesce("latest_started_policy".model, ${schema.sessions.model})`,
      reasoningEffort: sql<string>`coalesce("latest_started_policy".reasoning_effort, ${schema.sessions.reasoningEffort})`,
      latencyMode: sql<string>`coalesce("latest_started_policy".latency_mode, ${schema.sessions.latencyMode})`,
    })
    .from(schema.sessions)
    .leftJoinLateral(boundary, sql`true`)
    .leftJoinLateral(newest, sql`true`)
    .leftJoinLateral(latest, sql`true`)
    .where(
      and(eq(schema.sessions.workspaceId, workspaceId), anyOf(schema.sessions.id, [...sessionIds])),
    );
}
