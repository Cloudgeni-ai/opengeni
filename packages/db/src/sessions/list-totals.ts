import type { SessionListTotals, SiteConversationGroup } from "@opengeni/contracts";
import { type SQL, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows } from "../database";
import { sessionAwaitsConnectionSql } from "./input-wait-state";
import { SITE_CONVERSATION_GROUP_LIMIT } from "./list-filters";
import {
  chatNeedsPersonSql,
  listedNodeCtes,
  listedRootFilters,
  measuredChatColumns,
  measuredChatCursorJoin,
} from "./list-nodes";
import { type SiteRow, listedSiteRows, siteRowCtes } from "./list-site-rows";
import type { ListSessionsForSubjectOptions } from "./personal-state";

/**
 * One content-free graph aggregation, before pagination. Each root owns a
 * disjoint tree: a single-parent cycle cannot be reachable from a parentless
 * root, and a single-parent row has only one path from that root, so UNION ALL
 * needs no duplicate elimination. Exact target scopes
 * seed only their own row; pinned paths leave the ordinary project summaries.
 * Materialize narrow RLS-authorized rows before recursion so tree depth cannot
 * multiply base-table permission checks or personal-state scans.
 */
export async function sessionListTotalsInScope(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  withSiteRows = false,
  openingSearch?: SQL,
): Promise<SessionListTotals & { sites: SiteConversationGroup[]; sitesTruncated: boolean }> {
  const rootFilters = listedRootFilters(workspaceId, options, openingSearch);
  const rows = await rawRows<{
    needsYouCount: number;
    groups: SessionListTotals["groups"];
    sites: SiteRow[] | null;
  }>(
    db,
    sql`
    with recursive ${listedNodeCtes(workspaceId, options, rootFilters)}, asking as materialized (
      -- The sub-chats of pinned trees that need a person: normally none.
      select child.id, child.parent_session_id
      from (
        select id, parent_session_id, status, awaiting_connection_since,
          admission_block is not null as admission_blocked
        from ${schema.sessions}
        where workspace_id = ${workspaceId} and parent_session_id is not null
          and root_session_id in (select id from roots where related and not archived and pinned)
          -- The two states needs_person can hold in, as plain comparisons.
          and (status = 'requires_action' or awaiting_connection_since is not null)
        offset 0
      ) child
      where ${chatNeedsPersonSql(workspaceId, "child")}
    ), asking_path(id, parent_session_id) as (
      -- Up from each of them, through sub-chats this viewer may see, to the
      -- root. UNION ends a legacy parent cycle that never reaches one.
      select id, parent_session_id from asking
      union
      select parent.id, parent.parent_session_id
      from asking_path path join ${schema.sessions} parent
        on parent.workspace_id = ${workspaceId} and parent.id = path.parent_session_id
      where parent.parent_session_id is not null
    ), root_attention as materialized (
      select root.id, not root.archived and (
        root.status = 'failed'
        or (root.status = 'requires_action' and not root.admission_blocked)
        or ${sessionAwaitsConnectionSql(sql`root.status`, sql`root.awaiting_connection_since`)}
        -- Read once and hashed. Joined, one row estimated for the workspace made
        -- the planner aggregate every node again for each root.
        or root.id in (select root_id from nodes where ${chatNeedsPersonSql(workspaceId, "nodes")})
        or root.id in (select parent_session_id from asking_path)
      ) as needs_you
      from roots root
    ), measured as (
      select nodes.*,
        root.site_conversation as root_site_conversation, root.site_id as root_site_id,
        root.created_at as root_created_at,
        root.origin_title as root_origin_title,
        root.scheduled_task_id as root_scheduled_task_id,
        ${measuredChatColumns(workspaceId)}
      from nodes
      ${measuredChatCursorJoin(workspaceId)}
      join roots root on root.id = nodes.root_id
      where not root.archived and not nodes.pinned_path
        ${
          options.needsYouOnly
            ? sql`and nodes.root_id in (select id from root_attention where needs_you)`
            : sql``
        }
    ), grouped as (
      select channel_id as "channelId", count(*)::int as total,
        -- Top-level chats alone: the rows a project's own page lists.
        count(*) filter (where parent_session_id is null)::int as chats,
        -- A page that folds automation runs lists each automation's runs as
        -- one row: those rows, counted only for such a read.
        ${
          options.scheduledRuns === "group"
            ? sql`count(distinct coalesce('runs:' || root_scheduled_task_id, id::text))
                filter (where parent_session_id is null)::int as "foldedChats",`
            : sql``
        }
        count(*) filter (where needs_person)::int as attention,
        min(attention_since) filter (where needs_person) as "attentionSince",
        count(*) filter (where status = 'failed' and unread and not failure_handled)::int as failed,
        count(*) filter (where pause_revision is null and
          (status in ('running', 'recovering') or input_wait))::int as active,
        count(*) filter (where pause_revision is null and
          status in ('queued', 'waiting_capacity'))::int as queued,
        count(*) filter (where pause_revision is null and input_wait)::int as waiting,
        count(*) filter (where unread and not failure_handled)::int as unread,
        count(*) filter (where active_work)::int as "activeWork"
      from measured group by channel_id
    ), ${siteRowCtes(workspaceId, options, withSiteRows)}, site_status as (
      -- Status counts follow project totals: active, unpinned trees only.
      select conv.site_id, conv.row_channel_id, count(*)::int as total,
        count(*) filter (where node.needs_person)::int as attention,
        min(node.attention_since) filter (where node.needs_person) as "attentionSince",
        count(*) filter (where node.status = 'failed' and node.unread
          and not node.failure_handled)::int as failed,
        count(*) filter (where node.pause_revision is null and
          (node.status in ('running', 'recovering') or node.input_wait))::int as active,
        count(*) filter (where node.pause_revision is null and
          node.status in ('queued', 'waiting_capacity'))::int as queued,
        count(*) filter (where node.pause_revision is null and node.input_wait)::int as waiting,
        count(*) filter (where node.unread and not node.failure_handled)::int as unread,
        count(*) filter (where node.active_work)::int as "activeWork"
      from measured node join site_conv conv on conv.id = node.root_id
      group by conv.site_id, conv.row_channel_id
    ), site_grouped as (
      select site_rows.*, coalesce(status.total, 0) as total,
        coalesce(status.attention, 0) as attention, status."attentionSince",
        coalesce(status.failed, 0) as failed, coalesce(status.active, 0) as active,
        coalesce(status.queued, 0) as queued, coalesce(status.waiting, 0) as waiting,
        coalesce(status.unread, 0) as unread, coalesce(status."activeWork", 0) as "activeWork"
      from site_rows left join site_status status
        on status.site_id = site_rows."siteId"
        and status.row_channel_id is not distinct from site_rows."channelId"
    )
    select (select count(*)::int from root_attention where needs_you) as "needsYouCount",
      coalesce((select jsonb_agg(to_jsonb(grouped)) from grouped), '[]'::jsonb) as groups,
      coalesce((select jsonb_agg(to_jsonb(site_grouped)
        order by site_grouped.pinned desc, site_grouped."rankAt" desc nulls last,
          site_grouped."siteId", site_grouped."channelId")
        from site_grouped), '[]'::jsonb) as sites
  `,
  );
  const result = rows[0];
  const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);
  const sites = result?.sites ?? [];
  return {
    needsYouCount: Number(result?.needsYouCount ?? 0),
    groups: (result?.groups ?? []).map((group) => ({
      ...group,
      attentionSince: iso(group.attentionSince),
    })),
    sites: listedSiteRows(sites),
    sitesTruncated: sites.length > SITE_CONVERSATION_GROUP_LIMIT,
  };
}
