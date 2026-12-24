import type {
  SessionListChatCount,
  SessionListCounts,
  SessionListCountsRequest,
  SessionListTreeCount,
  SiteConversationGroup,
} from "@opengeni/contracts";
import { Param, type SQL, and, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows } from "../database";
import { anyOf } from "../sql-arrays";
import { sessionAwaitsConnectionSql } from "./input-wait-state";
import { SITE_CONVERSATION_GROUP_LIMIT } from "./list-filters";
import {
  listedNodeCtes,
  listedRootFilters,
  measuredChatColumns,
  measuredChatCursorJoin,
} from "./list-nodes";
import { type SiteRow, listedSiteRows, siteRowCtes } from "./list-site-rows";
import type { ListSessionsForSubjectOptions } from "./personal-state";

/**
 * How far back a complete read names the sub-chats it counted. A chat's
 * creation time is set when its transaction starts and the chat appears when
 * it commits, so a chat created before the read may be missing from it. No
 * such transaction runs this long.
 */
const RECENT_CHATS_INTERVAL = "15 minutes";

/**
 * Whether a list can answer with counts instead of totals: the plain view of a
 * workspace's active top-level chats, for someone who may see their sub-chats.
 */
export function sessionListCountsApply(options: ListSessionsForSubjectOptions): boolean {
  return (
    options.parentSessionId === null &&
    (options.archiveStatus ?? (options.archivedOnly ? "archived" : "active")) === "active" &&
    !options.pinsOnly &&
    !options.cursor &&
    !options.search?.trim() &&
    !options.needsYouOnly &&
    !options.mineOnly &&
    !options.contentArchivedOnly &&
    !options.originSiteId &&
    !options.siteAccessId &&
    !options.createdBy &&
    !options.updatedFrom &&
    !options.updatedBefore &&
    !options.createdFrom &&
    !options.createdBefore &&
    !options.scopeSubjectId &&
    !options.sessionIds &&
    !options.authorizationScope &&
    options.channelId === undefined &&
    options.scheduledTaskId === undefined
  );
}

/** What the totals of a plain list are summed from; see `SessionListCountState`. */
export async function sessionListCountsInScope(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  request: SessionListCountsRequest,
): Promise<SessionListCounts> {
  if (request === "all") {
    const read = await listedTrees(db, workspaceId, options, {});
    return { ...read, changed: [], gone: [] };
  }
  const { after } = request;
  const [hidden, changes, read] = await Promise.all([
    rawRows<{ sites: string }>(db, sql`select ${hiddenSites(workspaceId, options)} as sites`),
    request.changed.length
      ? changedChats(db, workspaceId, options, request.changed, after)
      : { changed: [], gone: [] },
    request.trees.length
      ? listedTrees(db, workspaceId, options, { ids: request.trees, after })
      : { trees: [] },
  ]);
  return { after, hiddenSites: hidden[0]!.sites, trees: read.trees, ...changes };
}

/** One value for the Sites that `archivedSiteConversationFilters` leaves out. */
const hiddenSites = (workspaceId: string, options: ListSessionsForSubjectOptions) => sql`(
    select md5(coalesce(string_agg(hidden.site_id::text, ',' order by hidden.site_id), ''))
    from ${schema.siteSidebarStates} hidden
    where hidden.workspace_id = ${workspaceId} and hidden.subject_id = ${options.subjectId}
      and hidden.archived_at is not null)`;

/** A row of `counted`: a chat of `nodes` with {@link measuredChatColumns}. */
const chatCountJson = sql`jsonb_strip_nulls(jsonb_build_object(
    'running', nullif(status in ('running', 'recovering'), false),
    'queued', nullif(status in ('queued', 'waiting_capacity'), false),
    'failed', nullif(status = 'failed', false),
    'waiting', nullif(input_wait, false),
    'needsPerson', nullif(needs_person, false),
    'attentionSince', case when needs_person then attention_since end,
    'unread', nullif(unread and not failure_handled, false),
    'activeWork', nullif(active_work, false),
    -- A prompt an admission block holds under Pause is paused work, as
    -- sessionActivity() reads it.
    'pausedWork', nullif(pause_revision is not null
      and status not in ('cancelled', 'failed')
      and (status <> 'requires_action' or admission_blocked)
      and (active_turn_id is not null or status in
        ('running', 'recovering', 'queued', 'waiting_capacity', 'requires_action')), false),
    'pinned', nullif(pinned, false)))`;

/** What a listed top-level chat carries besides its count. */
const topLevelJson = sql`jsonb_strip_nulls(jsonb_build_object(
    'siteId', case when site_conversation then site_id end,
    'scheduledTaskId', scheduled_task_id,
    'needsYou', nullif(status = 'failed' or (status = 'requires_action' and not admission_blocked)
      or ${sessionAwaitsConnectionSql(sql`status`, sql`awaiting_connection_since`)}, false)
  )) || jsonb_build_object('channelId', channel_id)`;

async function listedTrees(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  read: { ids?: readonly string[]; after?: string },
): Promise<{ after: string; hiddenSites: string; trees: SessionListTreeCount[] }> {
  const rootFilters = and(
    listedRootFilters(workspaceId, options),
    read.ids ? anyOf(schema.sessions.id, [...read.ids]) : undefined,
  )!;
  const rows = await rawRows<{
    after: string;
    hiddenSites: string;
    trees:
      | (Omit<SessionListTreeCount, "root" | "chats" | "recent"> & {
          root: SessionListChatCount;
          chats: SessionListChatCount[] | null;
          recent: string[] | null;
        })[]
      | null;
  }>(
    db,
    sql`
    with recursive ${listedNodeCtes(workspaceId, options, rootFilters, "with-pinned")}, bound as materialized (
      select coalesce(${read.after ?? null}::timestamptz,
        now() - ${RECENT_CHATS_INTERVAL}::interval) as after
    ), counted as (
      select nodes.id, nodes.root_id, nodes.parent_session_id, nodes.status, nodes.active_turn_id,
        nodes.awaiting_connection_since, nodes.admission_blocked, nodes.pause_revision,
        -- A pinned top-level chat pins its whole tree: that is the root's to say.
        nodes.pinned_path as pinned, nodes.created_at,
        ${measuredChatColumns(workspaceId)}
      from nodes
      ${measuredChatCursorJoin(workspaceId)}
    ), described as (
      select id, root_id, parent_session_id, pause_revision, created_at,
        ${chatCountJson} as count
      from counted
    ), trees as (
      select chat.root_id,
        count(*)::int - 1 as descendants,
        count(*) filter (where chat.parent_session_id = chat.root_id)::int as children,
        jsonb_agg(chat.count || jsonb_build_object('id', chat.id) ||
            case when chat.pause_revision is distinct from root.pause_revision
              then jsonb_build_object('pauseRevision', chat.pause_revision) else '{}'::jsonb end)
          filter (where chat.parent_session_id is not null and (chat.count <> '{}'::jsonb
            or chat.pause_revision is distinct from root.pause_revision)) as chats,
        jsonb_agg(chat.id) filter (where chat.parent_session_id is not null
          and chat.created_at > (select after from bound)) as recent
      from described chat join described root on root.id = chat.root_id
      group by chat.root_id
    )
    select to_char((select after from bound) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as after,
      ${hiddenSites(workspaceId, options)} as "hiddenSites",
      (select jsonb_agg(${topLevelJson} || jsonb_build_object(
          'descendants', trees.descendants, 'children', trees.children,
          'chats', trees.chats, 'recent', trees.recent,
          'root', root.count || jsonb_strip_nulls(jsonb_build_object('id', root.id,
            'pauseRevision', root.pause_revision, 'pinned', nullif(top.pinned, false)))))
        from trees
        join described root on root.id = trees.root_id
        join roots top on top.id = trees.root_id) as trees
  `,
  );
  return {
    after: rows[0]!.after,
    hiddenSites: rows[0]!.hiddenSites,
    trees: (rows[0]!.trees ?? []).map((tree) => ({
      ...tree,
      root: chatCount(tree.root),
      chats: (tree.chats ?? []).map(chatCount),
      recent: tree.recent ?? [],
    })),
  };
}

/**
 * The named chats that are in the list, found from the chat upwards: its tree
 * may hold thousands of chats that didn't change. A parent decides whether a
 * sub-chat's failure or question still is a person's, so the ones in those
 * states come along with a named parent.
 */
async function changedChats(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  ids: readonly string[],
  after: string,
): Promise<Pick<SessionListCounts, "changed" | "gone">> {
  const chatColumns = sql.raw(
    [
      "id",
      "parent_session_id",
      "root_session_id",
      "account_id",
      "status",
      "active_turn_id",
      "input_wait_until",
      "input_wait_turn_id",
      "awaiting_connection_since",
      "subtree_run_override_revision",
      "direct_control_state",
      "direct_pause_revision",
      "created_at",
      "channel_id",
      "site_id",
      "scheduled_task_id",
    ]
      .map((column) => `chat.${column}`)
      .join(", "),
  );
  const chats = sql`select ${chatColumns}, chat.admission_block is not null as admission_blocked,
        chat.site_access_root_id is not null as site_conversation
      from ${schema.sessions} chat`;
  const personal = (chat: SQL) => sql`left join lateral (
        select state.pinned, state.acknowledged_sequence, state.manually_unread_through,
          state.actively_working
        from ${schema.sessionPins} state
        where state.workspace_id = ${workspaceId} and state.subject_id = ${options.subjectId}
          and state.session_id = ${chat}
        offset 0
      ) personal on true`;
  const [row] = await rawRows<{
    named: { id: string; rootId: string }[] | null;
    changed:
      | {
          rootId: string;
          chat: SessionListChatCount;
          top: SessionListCounts["changed"][number]["top"] | null;
          direct: boolean;
          parent: boolean;
          recent: boolean;
        }[]
      | null;
  }>(
    db,
    sql`
    -- Each lookup is keyed by one chat. With a list of ids, a plan made for the
    -- average, small workspace could read all chats of a large one instead.
    with recursive named as materialized (
      select found.* from unnest(${new Param([...new Set(ids)])}::uuid[]) as wanted(id) cross join lateral (
        ${chats} where chat.workspace_id = ${workspaceId} and chat.id = wanted.id
        offset 0
      ) found
    ), chats as materialized (
      select * from named
      union
      select found.* from named cross join lateral (
        ${chats}
        where chat.workspace_id = ${workspaceId} and chat.parent_session_id = named.id
          and chat.status in ('failed', 'requires_action')
        offset 0
      ) found
    ), roots as materialized (
      select wanted.id from (select distinct root_session_id as id from chats) wanted
      cross join lateral (
        select from ${schema.sessions}
        where ${schema.sessions.id} = wanted.id and ${listedRootFilters(workspaceId, options)}
        offset 0
      ) listed
    ), upwards(chat_id, id, parent_session_id, override_revision, pause_revision, pinned) as (
      -- From each chat to its top-level chat. A pause holds what is below it
      -- unless a newer Resume of a subtree lies in between, so the newest
      -- Resume passed on the way decides. UNION ends a legacy parent cycle.
      select chats.id, chats.id, chats.parent_session_id,
        coalesce(chats.subtree_run_override_revision, 0),
        case when chats.direct_control_state = 'paused' then chats.direct_pause_revision end,
        coalesce(personal.pinned, false)
      from chats ${personal(sql`chats.id`)}
      where chats.root_session_id in (select id from roots)
      union
      select upwards.chat_id, parent.id, parent.parent_session_id,
        greatest(upwards.override_revision, coalesce(parent.subtree_run_override_revision, 0)),
        case when parent.direct_control_state = 'paused'
          and parent.direct_pause_revision >= upwards.override_revision
          then parent.direct_pause_revision end,
        coalesce(personal.pinned, false)
      from upwards
      join lateral (
        select above.id, above.parent_session_id, above.subtree_run_override_revision,
          above.direct_control_state, above.direct_pause_revision
        from ${schema.sessions} above
        where above.workspace_id = ${workspaceId} and above.id = upwards.parent_session_id
        offset 0
      ) parent on true
      ${personal(sql`parent.id`)}
    ), lineage as (
      select upwards.chat_id,
        -- Null when a chat on the way is out of this person's reach.
        min(upwards.id::text) filter (where upwards.parent_session_id is null)::uuid as root_id,
        greatest(max(upwards.pause_revision),
          case when max(control.workspace_state) = 'paused'
            and max(upwards.override_revision) <= max(control.workspace_pause_revision)
            then max(control.workspace_pause_revision) end) as pause_revision,
        coalesce(bool_or(upwards.pinned) filter (where upwards.parent_session_id is not null
          or upwards.id = upwards.chat_id), false) as pinned
      from upwards join ${schema.workspaceInferenceControls} control
        on control.workspace_id = ${workspaceId}
      group by upwards.chat_id
    ), nodes as (
      select chats.*, lineage.root_id, lineage.pause_revision, lineage.pinned,
        coalesce(case when personal.manually_unread_through is not null then -1
          else personal.acknowledged_sequence end, 0) as acknowledged_sequence,
        coalesce(personal.actively_working, false) as actively_working
      from chats join lineage on lineage.chat_id = chats.id ${personal(sql`chats.id`)}
      where lineage.root_id in (select id from roots)
    ), counted as (
      select nodes.*, ${measuredChatColumns(workspaceId)}
      from nodes
      ${measuredChatCursorJoin(workspaceId)}
    )
    select (select jsonb_agg(jsonb_build_object('id', id, 'rootId', root_session_id))
        from named) as named,
      (select jsonb_agg(jsonb_build_object('rootId', root_id,
          'chat', ${chatCountJson} || jsonb_build_object('id', id, 'pauseRevision', pause_revision),
          'top', case when parent_session_id is null then ${topLevelJson} end,
          'direct', parent_session_id = root_id,
          'parent', exists (select 1 from ${schema.sessions} child
            where child.workspace_id = ${workspaceId} and child.parent_session_id = counted.id),
          'recent', created_at > ${after}::timestamptz))
        from counted) as changed
  `,
  );
  const changed = (row!.changed ?? []).map((entry) => ({
    rootId: entry.rootId,
    chat: chatCount(entry.chat),
    ...(entry.top ? { top: entry.top } : {}),
    ...(entry.direct ? { direct: true as const } : {}),
    ...(entry.parent ? { parent: true as const } : {}),
    ...(entry.recent ? { recent: true as const } : {}),
  }));
  const listed = new Set(changed.map((entry) => entry.chat.id));
  const roots = new Map((row!.named ?? []).map(({ id, rootId }) => [id, rootId]));
  return {
    changed,
    gone: ids.filter((id) => !listed.has(id)).map((id) => ({ id, rootId: roots.get(id) ?? null })),
  };
}

function chatCount({ attentionSince, ...chat }: SessionListChatCount): SessionListChatCount {
  return attentionSince
    ? { ...chat, attentionSince: new Date(attentionSince).toISOString() }
    : chat;
}

/**
 * The Site rows of a list that answers with counts. Their status counts are
 * zero here: they are sums over the same counts.
 */
export async function sessionListSiteRowsInScope(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
): Promise<{ sites: SiteConversationGroup[]; sitesTruncated: boolean }> {
  const rows = await rawRows<SiteRow>(
    db,
    sql`
    with roots as materialized (
      -- Site conversations, and the chats that created a Site.
      select ${schema.sessions.id} as id, ${schema.sessions.channelId} as channel_id,
        ${schema.sessions.siteId} as site_id,
        ${schema.sessions.siteAccessRootId} is not null as site_conversation,
        ${schema.sessions.createdAt} as created_at,
        ${schema.sessions.metadata}->'_opengeniSiteOrigin'->>'title' as origin_title,
        exists (select 1 from ${schema.sessionPins} pin
          where pin.workspace_id = ${workspaceId} and pin.subject_id = ${options.subjectId}
            and pin.session_id = ${schema.sessions.id} and pin.pinned) as pinned
      from ${schema.sessions}
      where ${listedRootFilters(workspaceId, options)}
        and (${schema.sessions.siteAccessRootId} is not null or ${schema.sessions.id} = any(array(
          select source.root_session_id
          from ${schema.workspaceArtifacts} artifact
          join ${schema.workspaceArtifactVersions} version
            on version.workspace_id = artifact.workspace_id and version.artifact_id = artifact.id
            and version.revision = 1
          join ${schema.sessions} source
            on source.workspace_id = artifact.workspace_id and source.id = version.source_session_id
          where artifact.workspace_id = ${workspaceId} and artifact.status = 'active')))
    ), ${siteRowCtes(workspaceId, options, true)}
    select site_rows.*, 0 as total, 0 as attention, null as "attentionSince", 0 as failed,
      0 as active, 0 as queued, 0 as waiting, 0 as unread, 0 as "activeWork"
    from site_rows
    order by pinned desc, "rankAt" desc nulls last, "siteId", "channelId"
  `,
  );
  return {
    sites: listedSiteRows(rows),
    sitesTruncated: rows.length > SITE_CONVERSATION_GROUP_LIMIT,
  };
}
