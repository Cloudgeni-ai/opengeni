import type { SessionListTotals, SiteConversationGroup } from "@opengeni/contracts";
import { type SQL, and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows } from "../database";
import { sessionActivityAtSql } from "../session-activity-sql";
import { sessionAwaitsConnectionSql, sessionInputWaitDecidingTurnSql } from "./input-wait-state";
import {
  SITE_CONVERSATION_GROUP_LIMIT,
  archivedSiteConversationFilters,
  compareCodePoints,
  sessionFilters,
  sessionRelatedListScope,
} from "./list-filters";
import type { ListSessionsForSubjectOptions } from "./personal-state";
import { sessionArchivedSql } from "./session-rows";
import { sessionFailureHandledByParentSql, sessionQuestionsWithAgentSql } from "./tree-stats";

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
  const archiveStatus = options.archiveStatus ?? (options.archivedOnly ? "archived" : "active");
  // A grouped rail counts Site conversations in its project totals and gets
  // their Site rows here; its ordinary rows still omit them.
  const siteConversations = options.siteConversations ? "include" : undefined;
  // Sites this person opened or pinned join the rows only in the plain view: a root
  // filter (Mine, search, creator, dates, archived content, another person's
  // scope) or an agent caller lists only Sites its listed chats created.
  const withOpenedSites =
    withSiteRows &&
    !options.needsYouOnly &&
    !options.mineOnly &&
    !options.search?.trim() &&
    !options.contentArchivedOnly &&
    !options.scopeSubjectId &&
    !options.createdBy &&
    !options.updatedFrom &&
    !options.updatedBefore &&
    !options.createdFrom &&
    !options.createdBefore &&
    !options.sessionIds &&
    !options.authorizationScope?.agentAccessViewer;
  const rootFilters = and(
    eq(schema.sessions.workspaceId, workspaceId),
    ...sessionFilters(
      {
        ...options,
        ...(siteConversations ? { siteConversations } : {}),
        parentSessionId: null,
        needsYouOnly: false,
        archiveStatus: "all",
      },
      openingSearch,
    ),
    ...(archiveStatus === "all"
      ? []
      : [
          archiveStatus === "archived"
            ? sessionArchivedSql(sql`${schema.sessions}`)
            : sql`not (${sessionArchivedSql(sql`${schema.sessions}`)})`,
        ]),
    // A Site this person archived from their sidebar hides its conversations
    // with its row, as an archived chat hides its tree.
    ...(archiveStatus === "active" && siteConversations
      ? archivedSiteConversationFilters({ ...options, siteConversations })
      : []),
  );
  // A chat that waits for a person: for an answer no agent holds, or a card.
  const needsPerson = (chat: "nodes" | "child") => {
    const column = (name: string) => sql.raw(`${chat}.${name}`);
    return sql`case when ${column("status")} = 'requires_action'
      then not ${column("admission_blocked")}
        and not ${sessionQuestionsWithAgentSql(workspaceId, column("id"))}
      else ${sessionAwaitsConnectionSql(column("status"), column("awaiting_connection_since"))} end`;
  };
  const rows = await rawRows<{
    needsYouCount: number;
    groups: SessionListTotals["groups"];
    sites: Array<SiteConversationGroup & { rankAt?: string | null }> | null;
  }>(
    db,
    sql`
    -- Inline this subject's state so each lateral lookup can use the session
    -- key. A materialized workspace range has no index: generic estimates can
    -- choose to rescan the whole range once per root or descendant.
    with recursive personal_state as not materialized (
      select workspace_id, subject_id, session_id, pinned, archived,
        acknowledged_sequence, manually_unread_through, actively_working
      from ${schema.sessionPins}
      where workspace_id = ${workspaceId} and subject_id = ${options.subjectId}
    ), roots as materialized (
      select ${schema.sessions.id} as id, ${schema.sessions.channelId} as channel_id,
        ${schema.sessions.accountId} as account_id,
        ${schema.sessions.status} as status,
        ${schema.sessions.directControlState} as direct_control_state,
        ${schema.sessions.directPauseRevision} as direct_pause_revision,
        ${schema.sessions.subtreeRunOverrideRevision} as subtree_run_override_revision,
        ${schema.sessions.activeTurnId} as active_turn_id,
        ${schema.sessions.inputWaitUntil} as input_wait_until,
        ${schema.sessions.inputWaitTurnId} as input_wait_turn_id,
        ${schema.sessions.awaitingConnectionSince} as awaiting_connection_since,
        ${schema.sessions.admissionBlock} is not null as admission_blocked,
        ${schema.sessions.siteId} as site_id,
        ${schema.sessions.scheduledTaskId} as scheduled_task_id,
        ${schema.sessions.siteAccessRootId} is not null as site_conversation,
        ${schema.sessions.createdAt} as created_at,
        ${schema.sessions.metadata}->'_opengeniSiteOrigin'->>'title' as origin_title,
        ${sessionRelatedListScope(options.authorizationScope)} as related,
        ${sessionArchivedSql(sql`${schema.sessions}`)} as archived,
        coalesce(root_personal.pinned, false) as pinned,
        coalesce(case when root_personal.manually_unread_through is not null then -1
          else root_personal.acknowledged_sequence end, 0) as acknowledged_sequence,
        coalesce(root_personal.actively_working, false) as actively_working
      from ${schema.sessions}
      left join lateral (
        select * from personal_state where session_id = ${schema.sessions.id} offset 0
      ) root_personal on true
      where ${rootFilters}
    ), visible_children as materialized (
      -- Immutable root lineage excludes trees that cannot enter this recursion.
      -- Retain each child's RLS check and materialize once, so depth cannot
      -- multiply base-table or personal-state scans. Archived and pinned trees
      -- are in no project's summary, and hold most sub-chats of a long-used
      -- workspace: what a pinned tree still tells is read by asking_path.
      select child.id, child.parent_session_id, child.account_id, child.status, child.active_turn_id,
        child.input_wait_until, child.input_wait_turn_id, child.awaiting_connection_since,
        child.admission_block is not null as admission_blocked,
        child.subtree_run_override_revision,
        child.direct_control_state, child.direct_pause_revision,
        coalesce(personal.pinned, false) as pinned,
        coalesce(case when personal.manually_unread_through is not null then -1
          else personal.acknowledged_sequence end, 0) as acknowledged_sequence,
        coalesce(personal.actively_working, false) as actively_working
      from ${schema.sessions} child
      left join lateral (
        select * from personal_state where session_id = child.id offset 0
      ) personal on true
      where child.workspace_id = ${workspaceId} and child.parent_session_id is not null
        and exists (select 1 from roots root where root.related
          and not root.archived and not root.pinned and root.id = child.root_session_id)
    ), nodes(root_id, channel_id, id, parent_session_id, account_id, status, active_turn_id,
        input_wait_until, input_wait_turn_id, awaiting_connection_since, admission_blocked,
        pause_revision, pinned_path, related, acknowledged_sequence, actively_working) as (
      select root.id, root.channel_id, root.id, null::uuid, root.account_id, root.status,
        root.active_turn_id, root.input_wait_until, root.input_wait_turn_id,
        root.awaiting_connection_since, root.admission_blocked,
        greatest(
          case when control.workspace_state = 'paused' and
            (root.subtree_run_override_revision is null or
             root.subtree_run_override_revision <= control.workspace_pause_revision)
            then control.workspace_pause_revision end,
          case when root.direct_control_state = 'paused' then root.direct_pause_revision end
        ),
        root.pinned, root.related, root.acknowledged_sequence, root.actively_working
      from roots root join ${schema.workspaceInferenceControls} control
        on control.workspace_id = ${workspaceId}
      union all
      select parent.root_id, parent.channel_id, child.id, child.parent_session_id,
        child.account_id, child.status,
        child.active_turn_id, child.input_wait_until, child.input_wait_turn_id,
        child.awaiting_connection_since, child.admission_blocked,
        greatest(
          case when child.subtree_run_override_revision is null or
              child.subtree_run_override_revision <= parent.pause_revision
            then parent.pause_revision end,
          case when child.direct_control_state = 'paused' then child.direct_pause_revision end
        ),
        parent.pinned_path or child.pinned, parent.related,
        child.acknowledged_sequence, child.actively_working
      from nodes parent join visible_children child
        on child.parent_session_id = parent.id
      where parent.related
    ), asking as materialized (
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
      where ${needsPerson("child")}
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
        or root.id in (select root_id from nodes where ${needsPerson("nodes")})
        or root.id in (select parent_session_id from asking_path)
      ) as needs_you
      from roots root
    ), measured as (
      select nodes.*,
        root.site_conversation as root_site_conversation, root.site_id as root_site_id,
        root.created_at as root_created_at,
        root.origin_title as root_origin_title,
        root.scheduled_task_id as root_scheduled_task_id,
        cursor.last_meaningful_sequence > nodes.acknowledged_sequence as unread,
        -- Probed only for unread failures, the only ones it changes.
        case when nodes.status = 'failed'
          and cursor.last_meaningful_sequence > nodes.acknowledged_sequence
        then ${sessionFailureHandledByParentSql(
          workspaceId,
          sql`nodes.id`,
          sql`nodes.parent_session_id`,
        )} else false end as failure_handled,
        nodes.actively_working as active_work,
        case when nodes.status = 'requires_action' then (
          select min(turn.updated_at) from ${schema.sessionTurns} turn
          where turn.workspace_id = ${workspaceId} and turn.session_id = nodes.id
            and turn.status = 'requires_action'
        ) when ${sessionAwaitsConnectionSql(sql`nodes.status`, sql`nodes.awaiting_connection_since`)}
          then nodes.awaiting_connection_since end as attention_since,
        ${needsPerson("nodes")} as needs_person,
        nodes.status = 'idle' and nodes.active_turn_id is null
          and nodes.input_wait_until is not null
          and nodes.input_wait_turn_id = (
            select finished.id from ${schema.sessionTurns} finished
            where finished.workspace_id = ${workspaceId} and finished.session_id = nodes.id
              and finished.finished_at is not null
              and ${sessionInputWaitDecidingTurnSql(
                {
                  id: sql`finished.id`,
                  source: sql`finished.source`,
                  workspaceId: sql`finished.workspace_id`,
                  sessionId: sql`finished.session_id`,
                  finishedAt: sql`finished.finished_at`,
                  metadata: sql`finished.metadata`,
                },
                sql`nodes.input_wait_turn_id`,
              )}
            order by finished.finished_at desc, finished.position desc, finished.created_at desc limit 1
          ) as input_wait
      from nodes
      -- Probe only contributing nodes. A workspace-wide cursor scan evaluates
      -- its session visibility policy even for archived/pinned trees discarded
      -- by this query. Keep all RLS checks, but key them after node filtering.
      join lateral (
        select last_meaningful_sequence from ${schema.sessionEventCursors} cursor
        where cursor.workspace_id = ${workspaceId}
          and cursor.session_id = nodes.id and cursor.account_id = nodes.account_id
        offset 0
      ) cursor on true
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
    ), site_conv as (
      -- Site conversations nest under their Site's row in their own project.
      -- Pinned ones live with pins. Activity is read only for these rows, from
      -- the event cursor (1878), never for every listed or archived root.
      select root.*, root.channel_id as row_channel_id,
        ${sessionActivityAtSql(sql`root.id`)} as updated_at
      from roots root
      where ${
        withSiteRows
          ? sql`root.site_conversation and root.site_id is not null and not root.pinned
            ${
              options.needsYouOnly
                ? sql`and root.id in (select id from root_attention where needs_you)`
                : sql``
            }`
          : sql`false`
      }
    ), site_conv_totals as (
      select site_id, row_channel_id as channel_id, count(*)::int as conversations,
        min(created_at) as first_created_at, max(created_at) as created_at,
        (array_agg(origin_title order by updated_at desc, id desc)
          filter (where origin_title is not null))[1] as origin_title,
        max(updated_at) as activity_at
      from site_conv group by site_id, row_channel_id
    ), site_home as (
      -- A Site sits in the project of the chat that created it (the tree of
      -- its first version's session), as far as this viewer can see that
      -- chat, unless someone moved it to a project (or Default) since; new
      -- Site conversations are filed there too. Conversations in other
      -- projects never take the Site out of its own: a Site without
      -- conversations here is still listed here when this viewer lists its
      -- creating chat, or opened it. Candidates are the live Sites in this
      -- viewer's audience (one row each); revision 1 is a unique-index lookup.
      select artifact.id as site_id,
        case when placement.site_id is not null then placement.channel_id
          else creator.channel_id end as channel_id
      from ${schema.workspaceArtifacts} artifact
      join lateral (
        select version.source_session_id from ${schema.workspaceArtifactVersions} version
        where version.workspace_id = ${workspaceId} and version.artifact_id = artifact.id
          and version.revision = 1
      ) first_version on true
      left join ${schema.sessions} source
        on source.workspace_id = ${workspaceId} and source.id = first_version.source_session_id
      left join ${schema.sessions} creator
        on creator.workspace_id = ${workspaceId} and creator.id = source.root_session_id
        and creator.site_access_root_id is null
      left join ${schema.siteProjectPlacements} placement
        on placement.workspace_id = ${workspaceId} and placement.site_id = artifact.id
      where ${withSiteRows && !options.needsYouOnly ? sql`true` : sql`false`}
        and artifact.workspace_id = ${workspaceId} and artifact.status = 'active'
        and (artifact.visibility = 'workspace_shared'
          or artifact.owner_subject_id = ${options.subjectId})
        and not exists (
          select 1 from site_conv_totals filed
          where filed.site_id = artifact.id
            and filed.channel_id is not distinct from (case when placement.site_id is not null
              then placement.channel_id else creator.channel_id end))
        and (exists (select 1 from roots listed where listed.id = creator.id)
          ${
            // Opens and pins are this person's own plain-view state: a root
            // filter or an agent caller lists only Sites its chats created.
            withOpenedSites
              ? sql`or exists (
            select 1 from ${schema.siteOpens} opened
            where opened.workspace_id = ${workspaceId}
              and opened.subject_id = ${options.subjectId} and opened.site_id = artifact.id)
          or exists (
            select 1 from ${schema.siteSidebarStates} pin
            where pin.workspace_id = ${workspaceId} and pin.subject_id = ${options.subjectId}
              and pin.site_id = artifact.id and pin.pinned_at is not null)`
              : sql``
          })
    ), site_keys as (
      select * from site_conv_totals
      union all
      select site_id, channel_id, 0, null, null, null, null from site_home
    ), site_rows as (
      -- One row per Site and project. The title is the Site's current one when
      -- its audience includes this viewer (the catalog's rule; RLS only
      -- isolates the workspace), else the creation-time label. A row without
      -- conversations needs a live Site the viewer can see. A row's time is
      -- the Site's newest published version (creation is version 1) and
      -- nothing else: messages and turns in its conversations, or in the chat
      -- that created or published it, never move it, nor does opening it (an
      -- open only lists it). Archive, restore, rollback (Undo) and other
      -- updates to the Site's record add no version, so they never lift it
      -- either. A viewer who cannot read the Site sees no publishes, so its
      -- row keeps the time its first conversation here started, which
      -- messages do not change. Which rows the bound keeps is a separate
      -- question: pinned rows first, then the later of the newest publish and
      -- conversation activity, so a Site whose conversation runs or needs this
      -- person is never cut for an old publish. One extra row reports
      -- truncation.
      select key.site_id as "siteId", key.channel_id as "channelId",
        coalesce(site.title, key.origin_title, '') as title,
        key.conversations,
        coalesce(site.published_at, key.first_created_at) as "updatedAt",
        coalesce(key.created_at, site.created_at) as "createdAt",
        sidebar.pinned_at is not null as pinned, sidebar.pinned_at as "pinnedAt",
        greatest(site.published_at, key.activity_at, key.first_created_at) as "rankAt"
      from site_keys key
      left join lateral (
        select artifact.title, artifact.status, artifact.created_at,
          (select version.created_at from ${schema.workspaceArtifactVersions} version
            where version.workspace_id = ${workspaceId} and version.artifact_id = artifact.id
            order by version.revision desc limit 1) as published_at
        from ${schema.workspaceArtifacts} artifact
        where artifact.workspace_id = ${workspaceId} and artifact.id = key.site_id
          and (artifact.visibility = 'workspace_shared'
            or artifact.owner_subject_id = ${options.subjectId})
      ) site on true
      left join lateral (
        select state.pinned_at, state.archived_at from ${schema.siteSidebarStates} state
        where state.workspace_id = ${workspaceId} and state.subject_id = ${options.subjectId}
          and state.site_id = key.site_id
      ) sidebar on true
      -- This person's archived Sites leave their sidebar; pinned ones lead.
      where (key.conversations > 0 or site.status = 'active') and sidebar.archived_at is null
        ${options.channelId !== undefined ? sql`and key.channel_id is not distinct from ${options.channelId}::uuid` : sql``}
      order by 7 desc, 9 desc nulls last, 1, 2
      limit ${SITE_CONVERSATION_GROUP_LIMIT + 1}
    ), site_status as (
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
    // The bound keeps rows in rank order; the kept rows then sort by their
    // time, the newest publish.
    sites: sites
      .slice(0, SITE_CONVERSATION_GROUP_LIMIT)
      .map(({ pinned, pinnedAt, rankAt: _rankAt, ...site }) => ({
        ...site,
        updatedAt: iso(site.updatedAt)!,
        createdAt: iso(site.createdAt)!,
        attentionSince: iso(site.attentionSince),
        // Only a pinned row carries pin fields, so unpinned rows keep their shape.
        ...(pinned ? { pinned: true as const, pinnedAt: iso(pinnedAt ?? null) } : {}),
      }))
      .sort(
        (a, b) =>
          compareCodePoints(b.updatedAt, a.updatedAt) ||
          compareCodePoints(a.siteId, b.siteId) ||
          // As SQL orders it: a Site's Default row (no project) last.
          compareCodePoints(a.channelId ?? "\uffff", b.channelId ?? "\uffff"),
      ),
    sitesTruncated: sites.length > SITE_CONVERSATION_GROUP_LIMIT,
  };
}
