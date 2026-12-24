import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";

export const INTERACTION_ONLY_IDLE_BUCKETS = ["lt_30m", "30m_2h", "2h_6h", "gte_6h"] as const;
export type InteractionOnlyIdleBucket = (typeof INTERACTION_ONLY_IDLE_BUCKETS)[number];

export type InteractionOnlyLeaseCandidate = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
};

/** Most sandbox group ids one workspace read binds. A workspace with more warm
 * leases is read in several bounded pages, so neither the statement nor its
 * parameters grow with the workspace's lease count. */
export const INTERACTION_ONLY_IDLE_READ_PAGE = 1_000;

export function interactionOnlyIdleBucket(idleMs: number): InteractionOnlyIdleBucket {
  if (idleMs < 30 * 60_000) return "lt_30m";
  if (idleMs < 2 * 60 * 60_000) return "30m_2h";
  if (idleMs < 6 * 60 * 60_000) return "2h_6h";
  return "gte_6h";
}

/**
 * Read-only inventory of warm leases whose ONLY holders are Browser/Computer
 * interaction holders, bucketed by time since the newest interaction activity
 * (holder heartbeat, controller heartbeat, or last use). Interaction holders
 * deliberately never expire by timestamp, so such a box stays warm until its
 * session ends or the provider deadline; this makes that visible. Candidates
 * come from the sanctioned cross-workspace warm-lease list; each workspace is
 * then read under its own RLS scope, in pages of at most
 * INTERACTION_ONLY_IDLE_READ_PAGE leases. Grouping is linear in the candidate
 * count, so a workspace with thousands of warm leases costs one pass, not a
 * copy per lease. No lock beyond the snapshot is taken.
 */
export async function countInteractionOnlyWarmLeasesByIdle(
  db: Database,
  candidates: readonly InteractionOnlyLeaseCandidate[],
  options: { now?: Date; maxWorkspaces?: number; pageSize?: number } = {},
): Promise<Record<InteractionOnlyIdleBucket, number>> {
  const nowMs = (options.now ?? new Date()).getTime();
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? INTERACTION_ONLY_IDLE_READ_PAGE));
  const counts = Object.fromEntries(INTERACTION_ONLY_IDLE_BUCKETS.map((b) => [b, 0])) as Record<
    InteractionOnlyIdleBucket,
    number
  >;
  const byWorkspace = new Map<
    string,
    { accountId: string; workspaceId: string; groupIds: string[] }
  >();
  for (const candidate of candidates) {
    const key = `${candidate.accountId}:${candidate.workspaceId}`;
    const group = byWorkspace.get(key);
    if (group) group.groupIds.push(candidate.sandboxGroupId);
    else
      byWorkspace.set(key, {
        accountId: candidate.accountId,
        workspaceId: candidate.workspaceId,
        groupIds: [candidate.sandboxGroupId],
      });
  }
  let workspaces = 0;
  const maxWorkspaces = options.maxWorkspaces ?? 500;
  for (const { accountId, workspaceId, groupIds } of byWorkspace.values()) {
    if (workspaces >= maxWorkspaces) break;
    workspaces += 1;
    for (let start = 0; start < groupIds.length; start += pageSize) {
      // One array parameter per page: the statement text is the same for
      // every page and workspace, so it is planned once and never grows.
      const page = `{${groupIds.slice(start, start + pageSize).join(",")}}`;
      const rows = await withRlsContext(
        db,
        { accountId, workspaceId },
        async (scoped) =>
          await rawRows<{ last_activity_at: Date | string | null }>(
            scoped,
            sql`
            select max(greatest(
              holder.last_heartbeat_at,
              browser.controller_heartbeat_at, browser.last_used_at,
              computer.controller_heartbeat_at, computer.last_used_at
            )) as last_activity_at
            from sandbox_leases lease
            join sandbox_lease_holders holder
              on holder.lease_id = lease.id and holder.workspace_id = lease.workspace_id
            -- The IDs are computed before the joins. Row security keeps a join
            -- condition that contains a cast out of the primary key, and each
            -- holder then reads every session of the workspace. OFFSET 0 keeps
            -- the planner from putting the expressions back.
            cross join lateral (
              select ${heldSession("browser-session:")} as browser_session_id,
                ${heldSession("computer-session:")} as computer_session_id
              offset 0
            ) held
            left join browser_sessions browser
              on browser.id = held.browser_session_id
              and browser.workspace_id = lease.workspace_id
            left join computer_sessions computer
              on computer.id = held.computer_session_id
              and computer.workspace_id = lease.workspace_id
            where lease.account_id = ${accountId}
              and lease.workspace_id = ${workspaceId}
              and lease.sandbox_group_id = any(${page}::uuid[])
              and lease.liveness = 'warm'
            group by lease.id
            having bool_and(holder.kind = 'interaction')
          `,
          ),
        undefined,
        "none",
      );
      for (const row of rows) {
        const last = row.last_activity_at ? new Date(row.last_activity_at).getTime() : Number.NaN;
        counts[
          interactionOnlyIdleBucket(Number.isFinite(last) ? Math.max(0, nowMs - last) : Infinity)
        ] += 1;
      }
    }
  }
  return counts;
}

/** The session a holder id names, for a lookup by primary key; null for another holder. */
function heldSession(prefix: string) {
  const id = sql`substr(holder.holder_id, ${prefix.length + 1}::integer)`;
  return sql`case when starts_with(holder.holder_id, ${prefix}) and pg_input_is_valid(${id}, 'uuid')
                then ${id}::uuid end`;
}
