import type { SiteConversationGroup } from "@opengeni/contracts";
import { type SQL, sql } from "drizzle-orm";
import { appAvatarField } from "../app-avatar";
import * as schema from "../schema";
import { sessionActivityAtSql } from "../session-activity-sql";
import { SITE_CONVERSATION_GROUP_LIMIT, compareCodePoints } from "./list-filters";
import type { ListSessionsForSubjectOptions } from "./personal-state";

/**
 * The CTEs from `site_conv` to `site_rows`: one row per Site and project. They
 * read a CTE `roots` with the listed top-level chats (`id`, `channel_id`,
 * `site_id`, `site_conversation`, `created_at`, `origin_title`, `pinned`), and
 * `root_attention` when only chats that need this person are listed.
 */
export function siteRowCtes(
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  withSiteRows: boolean,
): SQL {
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
  return sql`site_conv as (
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
        greatest(site.published_at, key.activity_at, key.first_created_at) as "rankAt",
        site.avatar
      from site_keys key
      left join lateral (
        select artifact.title, artifact.status, artifact.created_at, artifact.avatar,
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
    )`;
}

export type SiteRow = Omit<SiteConversationGroup, "pinned" | "avatar"> & {
  pinned?: boolean;
  avatar?: unknown;
  rankAt?: string | null;
};

/** Site rows in the order a list shows them, without what only ranked them. */
export function listedSiteRows(sites: readonly SiteRow[]): SiteConversationGroup[] {
  const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);
  // The bound keeps rows in rank order; the kept rows then sort by their
  // time, the newest publish.
  return sites
    .slice(0, SITE_CONVERSATION_GROUP_LIMIT)
    .map(({ pinned, pinnedAt, avatar, rankAt: _rankAt, ...site }) => ({
      ...site,
      ...appAvatarField(avatar),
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
    );
}
