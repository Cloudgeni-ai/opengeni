import type {
  Session,
  SessionListEntryResponse,
  SessionListLatestTurn,
  SessionListResponse,
  SessionMcpServerMetadata,
} from "@opengeni/contracts";
import { sessionListEntry } from "@opengeni/contracts/session-list-entries";
import { PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS } from "@opengeni/contracts/session-titles";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  withSessionReadRls,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../database";
import { fromPostgresLosslessText, toPostgresLosslessText } from "../lossless-json";
import { membershipOutsidePersonalWorkspace } from "../personal-workspace-membership";
import { encodeActivityXid, isActivityXidToken } from "../session-activity-xid";
import { readsTogether } from "../database/reads-together";
import { withSessionListModelPolicy } from "../session-execution-policy";
import {
  projectSessionTextPrefix,
  sessionMcpProgressScalarIsEncodedSql,
  sessionTextStoragePrefixChars,
} from "../session-mcp-progress";
import { anyOf } from "../sql-arrays";
import {
  accountIdInRlsScope,
  subjectHasLiveWorkspaceAuthorityInScope,
} from "../workspace-authority";
import { withCurrentSessionInputWait } from "./input-wait-state";
import {
  SESSION_LIST_SERIALIZATION_MAX_ATTEMPTS,
  SessionListCursorError,
  SessionListCursorExpiredError,
  encodeSessionListCursor,
  sessionListFilterIdentity,
} from "./list-cursors";
import {
  type SessionListSortKey,
  scheduledRunCounts,
  scheduledRunFoldPage,
  sessionAuthorizationScopeFilter,
  sessionFilters,
  sessionIdsCoveredByAuthorizationRoots,
  sessionOpeningSearchCandidate,
  sessionOpeningSearchInScope,
  sessionParentFilter,
  sessionSearchFilter,
  sessionSearchWords,
  withRequiresActionSince,
  withoutPinnedSessions,
} from "./list-filters";
import type { ListSessionsOptions } from "./list-options";
import {
  sessionListCountsApply,
  sessionListCountsInScope,
  sessionListSiteRowsInScope,
} from "./list-counts";
import { sessionListTotalsInScope } from "./list-totals";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import {
  type ListSessionsForSubjectOptions,
  SessionListAccessError,
  isPostgresSerializationFailure,
  lockSessionPersonalStateShared,
} from "./personal-state";
import type {
  SessionRow,
  SessionRowWithSkills,
  SessionSkillsRead,
  SessionWithoutSkills,
  StoredSessionRowWithSkills,
} from "./row-types";
import {
  canonicalSessionRowsFromEventCursors,
  mapSession,
  mapSessionArchive,
  mapSessionAttention,
  mapSessionPin,
  mapSessionIfPresent,
  omitSessionSkills,
  sessionActivityFromEventCursor,
  sessionArchivedAtSql,
  sessionControlProjections,
  sessionReadColumns,
  sessionRowWithSkillsColumns,
} from "./session-rows";
import {
  EMPTY_SESSION_TREE_STATS,
  SESSION_LIST_MAX_PINNED,
  projectSessionForRelatedAccess,
  sessionIdsWithHandledFailure,
  sessionIdsWithQuestionsWithAgent,
  sessionLatestTurnsForSessions,
  sessionRequiresActionSinceForSessions,
  sessionTreeStatsForSessions,
} from "./tree-stats";

/**
 * Server-authoritative member-specific page. Pinned rows are returned separately
 * and omitted from ordinary pages, so list pagination cannot duplicate a
 * session. New pages use a bounded activity-revision keyset: page one freezes
 * the committed workspace revision and every continuation reads only `limit +
 * 1` candidate ids. Legacy short-lived snapshot cursors remain readable during
 * rolling upgrades, while hydration always joins live rows for current
 * lifecycle/title and authorization data. A response that never carries the
 * Skill folders passes `skills: "omit"`.
 */
export async function listSessionsForSubject(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  skills: SessionSkillsRead,
): Promise<SessionListWithoutSkillsResponse>;

export async function listSessionsForSubject(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  skills?: "read",
): Promise<SessionListResponse>;

export async function listSessionsForSubject(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  skills: SessionSkillsRead = "read",
): Promise<SessionListResponse | SessionListWithoutSkillsResponse> {
  const page = await readSessionListForSubject(db, workspaceId, options, false, skills);
  if ("projection" in page) throw new Error("Unexpected compact session projection");
  if (skills === "read") return page;
  return {
    ...page,
    pinned: page.pinned.map(omitSessionSkills),
    sessions: page.sessions.map(omitSessionSkills),
  };
}

/** A session-list page whose sessions were read without their Skill folders. */
export type SessionListWithoutSkillsResponse = Omit<SessionListResponse, "pinned" | "sessions"> & {
  pinned: SessionWithoutSkills[];
  sessions: SessionWithoutSkills[];
};

/** Same subject, paging and authorization fences, without execution configuration. */
export async function listSessionEntriesForSubject(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
): Promise<SessionListEntryResponse> {
  const page = await readSessionListForSubject(db, workspaceId, options, true);
  if (!("projection" in page)) throw new Error("Missing compact session projection");
  return page;
}

type SessionListReadAuthority = Pick<
  ListSessionsForSubjectOptions,
  "subjectId" | "authorizationScope" | "personalWorkspaceOwnerException"
>;

/** Apply the same removal fence to pages and their transient invalidation hints. */
export async function requireSessionListReadAuthorityInScope(
  tx: Database,
  workspaceId: string,
  options: SessionListReadAuthority,
): Promise<void> {
  // READ COMMITTED observes a removal that held the exclusive fence first. The
  // membership read is sent with the lock and runs after it, on a new snapshot.
  const membership = await readsTogether(async (scoped, start) => {
    const lock = start(lockSessionPersonalStateShared(scoped, workspaceId, options.subjectId));
    const rows = start(
      scoped
        .select({ id: schema.workspaceMemberships.id })
        .from(schema.workspaceMemberships)
        .where(
          and(
            eq(schema.workspaceMemberships.workspaceId, workspaceId),
            eq(schema.workspaceMemberships.subjectId, options.subjectId),
            membershipOutsidePersonalWorkspace(),
          ),
        )
        .limit(1),
    );
    await lock;
    return (await rows)[0];
  })(tx);
  // Non-user credentials legitimately have no membership. Managed personal
  // owners require the route's verified provenance AND current canonical grant.
  if (
    !membership &&
    options.subjectId.startsWith("user:") &&
    !(
      options.personalWorkspaceOwnerException === true &&
      (await subjectHasLiveWorkspaceAuthorityInScope(tx, {
        accountId: await accountIdInRlsScope(tx),
        workspaceId,
        subjectId: options.subjectId,
      }))
    )
  )
    throw new SessionListAccessError();
}

/** No configuration, parent IDs or inaccessible IDs cross the hint boundary. */
export async function listVisibleSessionInvalidationIds(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  authority: SessionListReadAuthority,
): Promise<string[]> {
  return (await listVisibleSessionInvalidationHints(db, workspaceId, sessionIds, authority))
    .sessionIds;
}

/**
 * Ordinary IDs plus, separately, the viewer's own visible Site conversations.
 * A rail with Site rows refreshes their summaries for the latter without
 * treating every unknown Site conversation as a full list invalidation.
 */
export async function listVisibleSessionInvalidationHints(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
  authority: SessionListReadAuthority,
): Promise<{ sessionIds: string[]; siteSessionIds: string[] }> {
  if (!sessionIds.length) return { sessionIds: [], siteSessionIds: [] };
  // Exactly the rows ordinary discovery omits (an agent keeps its own root).
  const ownRoot = authority.authorizationScope?.agentAccessViewer?.callerRootSessionId;
  const siteOnly = ownRoot
    ? sql<boolean>`(${schema.sessions.siteAccessRootId} is not null and ${schema.sessions.rootSessionId} is distinct from ${ownRoot}::uuid)`
    : sql<boolean>`${schema.sessions.siteAccessRootId} is not null`;
  return await withWorkspaceSubjectRls(
    db,
    workspaceId,
    authority.subjectId,
    async (tx) => {
      await requireSessionListReadAuthorityInScope(tx, workspaceId, authority);
      const rows = await tx
        .select({
          id: schema.sessions.id,
          site: siteOnly,
        })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, workspaceId),
            inArray(schema.sessions.id, sessionIds),
            // Hints carry no content. Site conversations use the same viewer
            // authorization (and agent bound) as `siteConversations=include`.
            ...sessionFilters({ ...authority, archiveStatus: "all", siteConversations: "include" }),
          ),
        );
      return {
        sessionIds: rows.filter((row) => !row.site).map((row) => row.id),
        siteSessionIds: rows.filter((row) => row.site).map((row) => row.id),
      };
    },
    { isolationLevel: "read committed" },
  );
}

/**
 * The options of the rail's own reads: pins, and root chats of the whole
 * workspace or one project. Their statements are the same for every reader and
 * their plans do not depend on the bound values, so they share a plan family
 * (see plan-affinity.ts). Any other option keeps planning with its values: a
 * plan for all values made the totals of "mine" twenty times slower, and the
 * "needs you" page of a large workspace among many small ones took minutes.
 * Measure a filter both ways in such a database before adding it.
 */
const PLAN_FAMILY_OPTIONS: ReadonlySet<string> = new Set<keyof ListSessionsForSubjectOptions>([
  "subjectId",
  "personalWorkspaceOwnerException",
  "limit",
  "cursor",
  "materializeSnapshot",
  "pinsOnly",
  "includePinned",
  "includeTotals",
  "counts",
  "treeStats",
  "parentSessionId",
  "channelId",
  "siteConversations",
  "scheduledRuns",
  "archivedOnly",
  "archiveStatus",
  "sortBy",
]);

function readsInPlanFamily(options: ListSessionsForSubjectOptions): boolean {
  // The branch of one chat is as selective as that chat's size.
  if (options.pinsOnly !== true && options.parentSessionId !== null) return false;
  return Object.entries(options).every(
    ([option, value]) => value === undefined || PLAN_FAMILY_OPTIONS.has(option),
  );
}

async function readSessionListForSubject(
  db: Database,
  workspaceId: string,
  options: ListSessionsForSubjectOptions,
  summary: boolean,
  skills: SessionSkillsRead = "read",
): Promise<SessionListResponse | SessionListEntryResponse> {
  const requestedLimit = options.limit ?? 50;
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(500, Math.max(1, Math.floor(requestedLimit)))
    : 50;
  const listInTransaction = async (): Promise<SessionListResponse | SessionListEntryResponse> => {
    return await withWorkspaceSubjectRls(
      db,
      workspaceId,
      options.subjectId,
      readsTogether(async (tx, start) => {
        await requireSessionListReadAuthorityInScope(tx, workspaceId, options);
        const searchWords = sessionSearchWords(options.search);
        const openingCandidate = sessionOpeningSearchCandidate(searchWords);
        const openingSearch = await sessionOpeningSearchInScope(tx, workspaceId, openingCandidate);

        const archiveMode = options.archiveStatus ?? (options.archivedOnly ? "archived" : "active");
        const sortBy = options.sortBy ?? (archiveMode === "archived" ? "archivedAt" : "updatedAt");
        if (options.archivedOnly && archiveMode !== "archived") {
          throw new SessionListCursorError("archivedOnly conflicts with archiveStatus");
        }
        if (options.includeTotals && options.parentSessionId !== null && !options.pinsOnly)
          throw new SessionListCursorError("Attention totals require root or global pin pages");
        const groupSites = options.siteConversations === "group";
        const foldRuns = options.scheduledRuns === "group";
        if (
          groupSites &&
          (options.parentSessionId !== null ||
            options.pinsOnly ||
            archiveMode === "archived" ||
            options.originSiteId ||
            options.siteAccessId)
        )
          throw new SessionListCursorError("App rows require an ordinary, non-archived root page");
        // Site rows are a complete section like pins: read once, with page one.
        const siteGroupsRequested = groupSites && !options.cursor;
        const countsRequested =
          options.counts && sessionListCountsApply(options) ? options.counts : undefined;
        // Sent first; the page below doesn't wait for it.
        const countsRead = countsRequested
          ? start(sessionListCountsInScope(tx, workspaceId, options, countsRequested))
          : undefined;
        const siteRowsRead =
          countsRequested && siteGroupsRequested
            ? start(sessionListSiteRowsInScope(tx, workspaceId, options))
            : undefined;
        const completeTotalsRead =
          !countsRequested && (options.includeTotals || siteGroupsRequested)
            ? start(
                sessionListTotalsInScope(
                  tx,
                  workspaceId,
                  options.pinsOnly
                    ? { ...options, archiveStatus: "active", parentSessionId: null }
                    : options,
                  siteGroupsRequested,
                  openingSearch,
                ),
              )
            : undefined;
        const filters = [
          eq(schema.sessions.workspaceId, workspaceId),
          ...sessionFilters(options, openingSearch),
        ];
        // A pinned Site conversation is a personal shortcut like any other pin.
        const pinnedFilters = groupSites
          ? [
              eq(schema.sessions.workspaceId, workspaceId),
              ...sessionFilters({ ...options, siteConversations: "include" }, openingSearch),
            ]
          : filters;
        const ordinaryPinFilter =
          archiveMode === "archived"
            ? sql`true`
            : or(isNull(schema.sessionPins.id), eq(schema.sessionPins.pinned, false))!;
        const parentFilter = sessionParentFilter(options.parentSessionId);
        const searchFilter = sessionSearchFilter(options.search);
        // Descendants inherit their root's archive ordering, just as they
        // inherit its archive visibility in sessionFilters.
        const archiveSortAt = sql`(select ${sessionArchivedAtSql(sql`archive_order`)}
              from ${schema.sessions} archive_order
              where archive_order.workspace_id = ${schema.sessions.workspaceId}
                and archive_order.id = ${schema.sessions.rootSessionId})`;
        // Locale-independent normalization shared with the UI contract. Do not
        // use localeCompare/lower(): those depend on deployment/client locale.
        const ordinarySortAt =
          sortBy === "name"
            ? sql`translate(btrim(coalesce(${schema.sessions.title}, '')), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') collate "C"`
            : sortBy === "createdAt"
              ? schema.sessions.createdAt
              : sortBy === "archivedAt"
                ? archiveSortAt
                : schema.sessionEventCursors.activityAt;
        const exactOrdinarySortAt =
          sortBy === "name"
            ? sql<string>`${ordinarySortAt}`
            : sql<string>`to_char(${ordinarySortAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
        const exactArchiveSortAt =
          archiveMode === "active"
            ? sql<string>`null`
            : sql<string>`to_char(${archiveSortAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
        const ordinaryKeys: SessionListSortKey[] =
          sortBy === "name"
            ? [
                { value: ordinarySortAt, direction: "asc" },
                { value: schema.sessions.id, direction: "asc" },
              ]
            : sortBy === "updatedAt"
              ? [
                  { value: schema.sessionEventCursors.activityXid, direction: "desc" },
                  { value: ordinarySortAt, direction: "desc" },
                  { value: schema.sessionEventCursors.sessionId, direction: "desc" },
                ]
              : [
                  { value: ordinarySortAt, direction: "desc" },
                  { value: schema.sessions.id, direction: "desc" },
                ];
        const ordinaryOrder = ordinaryKeys.map((key) =>
          key.direction === "asc" ? asc(key.value) : desc(key.value),
        );
        // Activity lives on the compact event cursor row (1878). For a browse
        // page in activity order, drive the query from its ordered index and
        // qualify each candidate against the live session before the limit.
        // An unrestricted join lets the planner drive from sessions and sort
        // the entire workspace, even when it only needs the newest few chats.
        const eventCursorJoin = and(
          eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
          eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
        );
        // A specific session, branch, project or indexed text search can be
        // much sparser than the workspace's activity. A short literal with no
        // usable trigram instead walks activity in order and stops at one page.
        // An activity window ("Older") also walks activity in order when it is
        // the only narrowing: a fold applies it as a plain cursor condition.
        const activityWindowOnly =
          sortBy === "updatedAt" &&
          (archiveMode === "active" || (archiveMode === "all" && searchWords.length > 0)) &&
          !options.authorizationScope &&
          !options.parentSessionId &&
          options.channelId === undefined &&
          !openingCandidate &&
          !options.sessionIds &&
          !options.originSiteId &&
          !options.siteAccessId &&
          !options.createdBy &&
          !options.createdFrom &&
          !options.createdBefore &&
          !options.scopeSubjectId &&
          !options.mineOnly &&
          !options.needsYouOnly &&
          !options.contentArchivedOnly;
        const activityFirst = activityWindowOnly && !options.updatedFrom && !options.updatedBefore;
        // A folded page selects its ids in a subquery, which walks the same
        // index for its ordinary chats.
        const cursorFirst = activityFirst && !foldRuns;
        // The activity window as plain cursor conditions (implied by the
        // filters, which read activity through a per-row lookup), so a walk on
        // a cursor index checks it in the index.
        const activityWindow =
          sortBy === "updatedAt"
            ? and(
                options.updatedFrom
                  ? gte(schema.sessionEventCursors.activityAt, options.updatedFrom)
                  : undefined,
                options.updatedBefore
                  ? lt(schema.sessionEventCursors.activityAt, options.updatedBefore)
                  : undefined,
              )
            : undefined;
        const listFilter = sessionListFilterIdentity(options);
        const now = new Date();

        if (options.pinsOnly && archiveMode === "archived") {
          throw new SessionListCursorError(
            "pins-only and archived session lists cannot be combined",
          );
        }
        if (options.pinsOnly && options.cursor) {
          throw new SessionListCursorError("pins-only session lists do not accept a cursor");
        }
        if (options.pinsOnly && options.includePinned === false) {
          throw new SessionListCursorError("pins-only session lists require pin hydration");
        }
        // Never reinterpret a boundary from a different ordering domain.
        // v4 envelopes retain the reserved snapshot id so older replicas also
        // take the typed expiry/rebase path instead of mixing sort domains.
        if (
          options.cursor &&
          ((options.cursor.kind === "snapshot" &&
            (sortBy !== "updatedAt" || archiveMode !== "active" || foldRuns)) ||
            (options.cursor.kind === "keyset" && (options.cursor.sortBy ?? "updatedAt") !== sortBy))
        ) {
          throw new SessionListCursorExpiredError();
        }
        // Every run passes the page's own predicate before it can hide or count.
        const foldMatching = and(
          ...filters,
          archiveMode === "archived"
            ? sql`true`
            : withoutPinnedSessions(workspaceId, options.subjectId),
        )!;
        // Filters few runs pass (a person, search, ids) find heads from the
        // matching runs; a walk down each automation's newest runs would step
        // over all of them. A date window keeps the walk: a recent one ("from")
        // matches the newest runs, which the walk reaches first, and an upper
        // bound ("before") skips the newer runs inside the run index.
        // A project page is one of these: few runs are filed in a project, so
        // a walk would step over every automation's runs to find none of them.
        // Chats outside any project (`channelId: null`) keep the walk.
        const foldSelective = Boolean(
          options.mineOnly ||
          options.needsYouOnly ||
          options.search?.trim() ||
          options.createdBy ||
          options.sessionIds ||
          options.originSiteId ||
          options.siteAccessId ||
          (options.channelId !== undefined && options.channelId !== null) ||
          // A scoped caller sees few runs: take heads from those, not from
          // every automation row security lets the walk visit.
          options.authorizationScope?.kind === "scoped" ||
          options.authorizationScope?.agentAccessViewer,
        );
        // A folded page selects its ids in a subquery of the same statement,
        // which applies the filters; an ordinary page applies them directly.
        const ordinaryPageFilter = (cursor: SQL | undefined, pageLimit: number) =>
          foldRuns
            ? and(
                eq(schema.sessions.workspaceId, workspaceId),
                scheduledRunFoldPage({
                  workspaceId,
                  matching: foldMatching,
                  selective: foldSelective,
                  activity: sortBy === "updatedAt",
                  activityFirst: activityWindowOnly,
                  walkBound: and(
                    // Activity is a plain column only where the walk reads the
                    // event cursor row (activity order).
                    activityWindow,
                    options.createdBefore
                      ? lt(schema.sessions.createdAt, options.createdBefore)
                      : undefined,
                  ),
                  keys: ordinaryKeys,
                  cursor,
                  limit: pageLimit,
                }),
              )
            : and(...filters, ordinaryPinFilter, cursor);

        // Configuration is never exposed by the summary branch. SQL substitutes
        // typed placeholders before transfer, so large JSON/prompt fields do not
        // become process allocations. Full reads select every original column
        // and, unless the caller omits them, the Skill folders a complete
        // Session carries.
        const fullColumns = sessionReadColumns(skills);
        const listColumns = summary
          ? {
              ...fullColumns,
              resources: sql<SessionRow["resources"]>`'[]'::jsonb`,
              skills: sql<SessionRowWithSkills["skills"]>`'[]'::jsonb`,
              tools: sql<SessionRow["tools"]>`'[]'::jsonb`,
              instructions: sql<SessionRow["instructions"]>`null::text`,
              initialModelContext: sql<SessionRow["initialModelContext"]>`null::text`,
              agentConfig: sql<SessionRow["agentConfig"]>`null::jsonb`,
              mcpApprovalPolicies: sql<SessionRow["mcpApprovalPolicies"]>`null::jsonb`,
              // Only list-entry fields are reliable here: `unattended` is not
              // (the create option's key is left out) and SessionListEntry omits it.
              metadata: sql<SessionRow["metadata"]>`jsonb_build_object(
            'scheduledTaskId', ${schema.sessions.metadata}->'scheduledTaskId',
            '_opengeniSiteOrigin', ${schema.sessions.metadata}->'_opengeniSiteOrigin')`,
              createdByContext: sql<
                SessionRow["createdByContext"]
              >`jsonb_build_object('label', ${schema.sessions.createdByContext}->'label')`,
              // Each tagged code unit may expand in storage. Derive the worst-case
              // prefix from the codec, then apply the exact shared logical scan bound.
              initialMessage: sql<string>`left(${schema.sessions.initialMessage},
            case when ${schema.sessions.initialMessageCodecVersion} = 1
              then ${PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS * toPostgresLosslessText("\0").length}::integer
              else ${PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS}::integer end)`,
            }
          : fullColumns;
        // One person's state for a chat, read by its full key. A plain join lets a
        // plan for the average person, who has a row or two, match by person
        // alone and reread all of a busy person's rows for every chat. The key is
        // unique; LIMIT 1 keeps the planner from flattening the lookup.
        const personalState = tx
          .select()
          .from(schema.sessionPins)
          .where(
            and(
              eq(schema.sessionPins.workspaceId, workspaceId),
              eq(schema.sessionPins.subjectId, options.subjectId),
              eq(schema.sessionPins.sessionId, schema.sessions.id),
            ),
          )
          .limit(1)
          .as("session_pins");
        const readOrdinaryRows = (pageSize: number, boundary?: SQL) => {
          const columns = {
            id: schema.sessions.id,
            session: listColumns,
            pin: schema.sessionPins,
            sortAt: exactOrdinarySortAt,
            archiveAt: exactArchiveSortAt,
            sortXid: sql<string>`${schema.sessionEventCursors.activityXid}::text`,
          };
          const rows = cursorFirst
            ? tx
                .select(columns)
                .from(schema.sessionEventCursors)
                .innerJoinLateral(
                  // The session primary key permits at most one match. LIMIT
                  // 1 keeps the lookup lateral rather than letting the planner
                  // flatten it into an unordered join. Both tables retain RLS.
                  tx
                    .select({
                      ...getTableColumns(schema.sessions),
                      ...(!summary && skills === "read"
                        ? {
                            skills: schema.sessionSkillColumns.skills,
                            skillSetDigest: schema.sessionSkillColumns.skillSetDigest,
                          }
                        : {}),
                    })
                    .from(schema.sessions)
                    .where(eventCursorJoin)
                    .limit(1)
                    .as("sessions"),
                  sql`true`,
                )
            : tx
                .select(columns)
                .from(schema.sessions)
                .innerJoin(schema.sessionEventCursors, eventCursorJoin);
          return rows
            .leftJoinLateral(personalState, sql`true`)
            .where(
              and(
                ...(cursorFirst ? [eq(schema.sessionEventCursors.workspaceId, workspaceId)] : []),
                ordinaryPageFilter(boundary, pageSize),
              ),
            )
            .orderBy(...ordinaryOrder)
            .limit(pageSize);
        };
        const readPinnedRows = () =>
          start(
            tx
              .select({ session: listColumns, pin: schema.sessionPins })
              .from(schema.sessionPins)
              .innerJoin(schema.sessions, eq(schema.sessions.id, schema.sessionPins.sessionId))
              .where(
                and(
                  eq(schema.sessionPins.workspaceId, workspaceId),
                  eq(schema.sessionPins.subjectId, options.subjectId),
                  eq(schema.sessionPins.pinned, true),
                  ...pinnedFilters,
                ),
              )
              .orderBy(desc(schema.sessionPins.pinnedAt), desc(schema.sessions.id))
              .limit(SESSION_LIST_MAX_PINNED + 1),
          );
        const withPinned = archiveMode !== "archived" && options.includePinned !== false;
        let pinnedRead: ReturnType<typeof readPinnedRows> | undefined;
        // The pinned rows are read right behind the page, without waiting for it.
        const readOrdinaryPage = async (pageSize: number, boundary?: SQL) => {
          const page = start(readOrdinaryRows(pageSize, boundary));
          if (withPinned) pinnedRead = readPinnedRows();
          return await page;
        };
        let pageIds: string[];
        // Keep each selected row in the same MVCC statement as its filters and
        // keyset boundary. A second READ COMMITTED hydration can observe a move
        // or activity change and return content that no longer matches the page.
        let selectedOrdinaryRows:
          | Array<{
              session: StoredSessionRowWithSkills;
              pin: typeof schema.sessionPins.$inferSelect | null;
            }>
          | undefined;
        let nextCursor: string | null = null;
        // Keep archive ordering precision in the public root projection as well
        // as the cursor. Drizzle's Date hydration otherwise loses microseconds.
        const exactArchiveTimestamps = new Map<string, string>();
        // The public selected date key must match the SQL/cursor key so clients
        // merging pages do not collapse sub-millisecond ordering into id ties.
        const exactOrdinaryTimestamps = new Map<string, string>();
        if (options.pinsOnly) {
          // The rail polls the complete personal pin section independently from
          // its root page. Do not turn that cheap projection into an O(N)
          // ordinary-session scan or a throwaway continuation snapshot.
          pageIds = [];
        } else if (options.cursor?.kind === "snapshot") {
          const cursor = options.cursor;
          if (
            cursor.parentSessionFilter !== parentFilter ||
            cursor.search !== searchFilter ||
            cursor.archiveMode !== archiveMode ||
            (cursor.filter ?? "all") !== listFilter ||
            listFilter !== "all"
          ) {
            throw new SessionListCursorError("session list cursor does not match its filters");
          }
          const [snapshot] = await tx
            .select()
            .from(schema.sessionListSnapshots)
            .where(
              and(
                eq(schema.sessionListSnapshots.id, cursor.snapshotId),
                eq(schema.sessionListSnapshots.workspaceId, workspaceId),
                eq(schema.sessionListSnapshots.subjectId, options.subjectId),
              ),
            )
            .limit(1);
          if (!snapshot || snapshot.expiresAt.getTime() <= now.getTime()) {
            throw new SessionListCursorExpiredError();
          }
          if (
            snapshot.parentSessionFilter !== parentFilter ||
            (snapshot.search ?? null) !== searchFilter ||
            snapshot.archiveMode !== archiveMode ||
            cursor.offset > snapshot.ordinarySessionIds.length
          ) {
            throw new SessionListCursorError();
          }
          let nextOffset: number | null = null;
          {
            // A host may revoke rows between pages. Scan the immutable snapshot
            // in bounded database-filtered batches until this page is full plus
            // one authorized lookahead; never hydrate a stale broad slice and
            // return a short/empty page while later authorized rows still exist.
            const visible: Array<{ id: string; offsetAfter: number }> = [];
            const scanBatchSize = Math.max(500, Math.min(2_000, limit * 4));
            let scanOffset = cursor.offset;
            while (scanOffset < snapshot.ordinarySessionIds.length && visible.length < limit + 1) {
              const batchEnd = Math.min(
                snapshot.ordinarySessionIds.length,
                scanOffset + scanBatchSize,
              );
              const candidates = snapshot.ordinarySessionIds.slice(scanOffset, batchEnd);
              const allowedRows = await tx
                .select({ id: schema.sessions.id })
                .from(schema.sessions)
                .where(
                  and(
                    eq(schema.sessions.workspaceId, workspaceId),
                    anyOf(schema.sessions.id, candidates),
                    sql`${schema.sessions.siteAccessRootId} is null`,
                    ...(options.authorizationScope
                      ? [sessionAuthorizationScopeFilter(options.authorizationScope)]
                      : []),
                  ),
                );
              const allowed = new Set(allowedRows.map((row) => row.id));
              for (let index = 0; index < candidates.length; index += 1) {
                const id = candidates[index]!;
                if (allowed.has(id)) {
                  visible.push({ id, offsetAfter: scanOffset + index + 1 });
                  if (visible.length >= limit + 1) break;
                }
              }
              scanOffset = batchEnd;
            }
            pageIds = visible.slice(0, limit).map((row) => row.id);
            if (visible.length > limit) {
              nextOffset = visible[limit - 1]!.offsetAfter;
            }
          }
          if (nextOffset !== null) {
            nextCursor = encodeSessionListCursor({
              kind: "snapshot",
              snapshotId: snapshot.id,
              offset: nextOffset,
              parentSessionFilter: snapshot.parentSessionFilter,
              search: snapshot.search ?? null,
              archiveMode: snapshot.archiveMode,
              filter: "all",
            });
          }
        } else if (options.materializeSnapshot === false) {
          const ordinaryIdRows = await readOrdinaryPage(limit);
          pageIds = ordinaryIdRows.map((row) => row.id);
          selectedOrdinaryRows = ordinaryIdRows;
          if (sortBy === "updatedAt" || sortBy === "createdAt") {
            for (const row of ordinaryIdRows) exactOrdinaryTimestamps.set(row.id, row.sortAt);
          }
          if (archiveMode !== "active") {
            for (const row of ordinaryIdRows) exactArchiveTimestamps.set(row.id, row.archiveAt);
          }
        } else {
          // A legacy boundary is in a different ordering domain. Restart rather
          // than interpreting its counter as an xid and silently losing rows.
          const requestedCursor = options.cursor?.kind === "keyset" ? options.cursor : undefined;
          const cursor =
            requestedCursor && isActivityXidToken(requestedCursor.snapshotRevision)
              ? requestedCursor
              : undefined;
          if (
            cursor &&
            (cursor.parentSessionFilter !== parentFilter ||
              cursor.search !== searchFilter ||
              cursor.archiveMode !== archiveMode ||
              (cursor.filter ?? "all") !== listFilter)
          ) {
            throw new SessionListCursorError("session list cursor does not match its filters");
          }
          const snapshotRevision = encodeActivityXid("0");
          const timestampCursorPredicate = cursor
            ? sortBy === "name"
              ? or(
                  sql`${ordinarySortAt} > ${cursor.sortAt}::text collate "C"`,
                  and(
                    sql`${ordinarySortAt} = ${cursor.sortAt}::text collate "C"`,
                    gt(schema.sessions.id, cursor.id),
                  ),
                )
              : or(
                  sql`${ordinarySortAt} < ${cursor.sortAt}::text::timestamptz`,
                  and(
                    sql`${ordinarySortAt} = ${cursor.sortAt}::text::timestamptz`,
                    lt(schema.sessions.id, cursor.id),
                  ),
                )
            : undefined;
          const cursorPredicate =
            sortBy === "updatedAt" && cursor
              ? sql`(${schema.sessionEventCursors.activityXid}, ${schema.sessionEventCursors.activityAt}, ${schema.sessionEventCursors.sessionId})
                < (${cursor.sortXid ?? "0"}::xid8, ${cursor.sortAt}::timestamptz, ${cursor.id}::uuid)`
              : timestampCursorPredicate;
          const ordinaryIdRows = await readOrdinaryPage(limit + 1, cursorPredicate);
          const hasMore = ordinaryIdRows.length > limit;
          const page = ordinaryIdRows.slice(0, limit);
          pageIds = page.map((row) => row.id);
          selectedOrdinaryRows = page;
          if (sortBy === "updatedAt" || sortBy === "createdAt") {
            for (const row of page) exactOrdinaryTimestamps.set(row.id, row.sortAt);
          }
          if (archiveMode !== "active") {
            for (const row of page) exactArchiveTimestamps.set(row.id, row.archiveAt);
          }
          const last = page.at(-1);
          if (hasMore && last) {
            nextCursor = encodeSessionListCursor({
              kind: "keyset",
              sortBy,
              snapshotRevision,
              sortXid: last.sortXid,
              sortAt: last.sortAt,
              id: last.id,
              parentSessionFilter: parentFilter,
              search: searchFilter,
              archiveMode,
              filter: listFilter,
            });
          }
        }
        const pinnedLookaheadRows = withPinned ? await (pinnedRead ?? readPinnedRows()) : [];
        const pinnedTruncated = pinnedLookaheadRows.length > SESSION_LIST_MAX_PINNED;
        const pinnedRows = pinnedLookaheadRows.slice(0, SESSION_LIST_MAX_PINNED);
        const ordinaryRows =
          selectedOrdinaryRows ??
          (pageIds.length === 0
            ? []
            : await tx
                .select({ session: listColumns, pin: schema.sessionPins })
                .from(schema.sessions)
                .leftJoinLateral(personalState, sql`true`)
                .where(
                  and(
                    eq(schema.sessions.workspaceId, workspaceId),
                    anyOf(schema.sessions.id, pageIds),
                    ...(options.authorizationScope
                      ? [sessionAuthorizationScopeFilter(options.authorizationScope)]
                      : []),
                    ordinaryPinFilter,
                  ),
                ));
        const ordinaryById = new Map(ordinaryRows.map((row) => [row.session.id, row]));
        const pageRows = pageIds.flatMap((id) => {
          const row = ordinaryById.get(id);
          return row ? [row] : [];
        });
        const ids = [
          ...pinnedRows.map((row) => row.session.id),
          ...pageRows.map((row) => row.session.id),
        ];
        // Facts about the selected rows; none needs another's result.
        const rowSessions = [...pinnedRows, ...pageRows].map((row) => row.session);
        // A page whose counts can't be given keeps them, as from an older server.
        const withoutTreeStats = new Set(
          options.treeStats === "children" && (!options.counts || countsRequested)
            ? rowSessions.filter((session) => !session.parentSessionId).map((session) => session.id)
            : [],
        );
        const taskIdByRow = new Map<string, string>();
        if (foldRuns) {
          for (const row of pageRows) {
            const taskId = row.session.scheduledTaskId;
            if (taskId) taskIdByRow.set(row.session.id, taskId);
          }
        }
        const rootRelatedRead = start(
          sessionIdsCoveredByAuthorizationRoots(tx, workspaceId, ids, options.authorizationScope),
        );
        const [
          canonicalRows,
          rowsWithModel,
          mcpServers,
          rootRelatedIds,
          requiresActionSince,
          controls,
          latestTurns,
          treeStats,
          runCounts,
          completeTotals,
          counts,
          siteRows,
        ] = await Promise.all([
          start(canonicalSessionRowsFromEventCursors(tx, workspaceId, rowSessions, false)),
          // Every list page names each row's model with two fixed index probes
          // per row. The effective-policy walk can scan back over every turn
          // started since the last settings write, which took seconds on long
          // sessions; a single-session read still uses it.
          start(withSessionListModelPolicy(tx, workspaceId, rowSessions)),
          summary
            ? new Map<string, SessionMcpServerMetadata[]>()
            : start(sessionMcpServerMetadataForSessions(tx, workspaceId, ids)),
          rootRelatedRead,
          start(
            sessionRequiresActionSinceForSessions(
              tx,
              workspaceId,
              rowSessions
                .filter((session) => session.status === "requires_action")
                .map((session) => session.id),
            ),
          ),
          start(sessionControlProjections(tx, workspaceId, ids)),
          summary
            ? start(sessionLatestTurnsForSessions(tx, workspaceId, ids))
            : new Map<string, SessionListLatestTurn>(),
          start(
            rootRelatedRead.then((covered) =>
              sessionTreeStatsForSessions(
                tx,
                workspaceId,
                [...covered].filter((id) => !withoutTreeStats.has(id)),
                options.subjectId,
              ),
            ),
          ),
          foldRuns
            ? start(
                scheduledRunCounts(tx, {
                  workspaceId,
                  matching: foldMatching,
                  taskIds: [...taskIdByRow.values()],
                  activityWindow: and(
                    options.updatedFrom
                      ? gte(schema.sessionEventCursors.activityAt, options.updatedFrom)
                      : undefined,
                    options.updatedBefore
                      ? lt(schema.sessionEventCursors.activityAt, options.updatedBefore)
                      : undefined,
                  ),
                }),
              )
            : undefined,
          completeTotalsRead,
          countsRead,
          siteRowsRead,
        ]);
        const totals =
          options.includeTotals && completeTotals
            ? { needsYouCount: completeTotals.needsYouCount, groups: completeTotals.groups }
            : undefined;
        const listedSites = siteRows ?? completeTotals;
        const siteGroups = siteGroupsRequested ? (listedSites?.sites ?? []) : undefined;
        const siteGroupsTruncated = siteGroupsRequested && listedSites?.sitesTruncated === true;
        // Pins are never folded; only an ordinary row stands for its runs.
        const scheduledRunsBySessionId = new Map<string, { count: number; truncated?: true }>();
        for (const [sessionId, taskId] of taskIdByRow)
          scheduledRunsBySessionId.set(sessionId, runCounts?.get(taskId) ?? { count: 1 });
        const modelBySessionId = new Map(rowsWithModel.map((row) => [row.id, row]));
        const canonicalSessionById = new Map(
          canonicalRows.map((row) => {
            const { model, reasoningEffort, latencyMode } = modelBySessionId.get(row.id)!;
            return [row.id, { ...row, model, reasoningEffort, latencyMode }];
          }),
        );
        // A chat deleted since the page was selected has no cursor or control
        // left. It leaves its section; the page's cursor and limits stand.
        const stillListed = (row: (typeof pinnedRows)[number] | (typeof pageRows)[number]) =>
          canonicalSessionById.has(row.session.id) && controls.has(row.session.id);
        const listedPins = pinnedRows.filter(stillListed);
        const listedRows = pageRows.filter(stillListed);
        const mapListSession = (
          row: (typeof pinnedRows)[number] | (typeof pageRows)[number],
        ): Session => {
          const canonical = canonicalSessionById.get(row.session.id);
          if (!canonical)
            throw new Error(`Session event cursor missing for session ${row.session.id}`);
          const session = summary
            ? {
                ...canonical,
                initialMessage: fromPostgresLosslessText(
                  canonical.initialMessage,
                  canonical.initialMessageCodecVersion,
                ).slice(0, PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS),
                initialMessageCodecVersion: 0,
              }
            : canonical;
          const control = controls.get(session.id);
          if (!control) throw new Error(`Effective control missing for session ${session.id}`);
          return projectSessionForRelatedAccess(
            withRequiresActionSince(
              {
                ...mapSession(
                  session,
                  control,
                  mcpServers.get(session.id) ?? [],
                  mapSessionPin(row.pin),
                  mapSessionAttention(session, row.pin),
                  {
                    ...mapSessionArchive(row.pin),
                    ...(exactArchiveTimestamps.get(session.id)
                      ? { archivedAt: exactArchiveTimestamps.get(session.id)! }
                      : {}),
                  },
                  { subjectId: options.subjectId },
                ),
                ...(sortBy === "updatedAt" && exactOrdinaryTimestamps.has(session.id)
                  ? { updatedAt: exactOrdinaryTimestamps.get(session.id)! }
                  : {}),
                ...(sortBy === "createdAt" && exactOrdinaryTimestamps.has(session.id)
                  ? { createdAt: exactOrdinaryTimestamps.get(session.id)! }
                  : {}),
                ...(withoutTreeStats.has(session.id)
                  ? {}
                  : { treeStats: treeStats.get(session.id) ?? EMPTY_SESSION_TREE_STATS }),
                ...(scheduledRunsBySessionId.has(session.id)
                  ? { scheduledRuns: scheduledRunsBySessionId.get(session.id)! }
                  : {}),
              },
              requiresActionSince,
            ),
            rootRelatedIds.has(session.id) ? "root" : "target",
          );
        };
        const listEntry = (row: (typeof pinnedRows)[number] | (typeof pageRows)[number]) => ({
          ...sessionListEntry(mapListSession(row)),
          // A folded page names an automation only on its runs (the column),
          // so a chat whose metadata merely names it is never grouped in.
          ...(foldRuns ? { scheduledTaskId: row.session.scheduledTaskId ?? null } : {}),
          latestTurn: latestTurns.get(row.session.id) ?? null,
        });
        if (summary)
          return {
            projection: "summary",
            ...(totals ? { totals } : {}),
            ...(counts ? { counts } : {}),
            ...(options.needsYouOnly ? { needsYouOnly: true as const } : {}),
            ...(options.contentArchivedOnly ? { contentArchivedOnly: true as const } : {}),
            ...(options.mineOnly ? { mineOnly: true as const } : {}),
            ...(options.sessionIds ? { sessionIdsApplied: true as const } : {}),
            ...(options.siteConversations ? { siteConversations: options.siteConversations } : {}),
            ...(siteGroups ? { siteGroups } : {}),
            ...(siteGroupsTruncated ? { siteGroupsTruncated: true } : {}),
            ...(foldRuns ? { scheduledRuns: "group" as const } : {}),
            pinned: listedPins.map(listEntry),
            pinnedTruncated,
            sessions: listedRows.map(listEntry),
            nextCursor,
            sortBy,
            archiveStatus: archiveMode,
          };
        return {
          ...(totals ? { totals } : {}),
          ...(counts ? { counts } : {}),
          ...(options.needsYouOnly ? { needsYouOnly: true as const } : {}),
          ...(options.contentArchivedOnly ? { contentArchivedOnly: true as const } : {}),
          ...(options.mineOnly ? { mineOnly: true as const } : {}),
          ...(options.sessionIds ? { sessionIdsApplied: true as const } : {}),
          ...(options.siteConversations ? { siteConversations: options.siteConversations } : {}),
          ...(siteGroups ? { siteGroups } : {}),
          ...(siteGroupsTruncated ? { siteGroupsTruncated: true } : {}),
          ...(foldRuns ? { scheduledRuns: "group" as const } : {}),
          pinned: listedPins.map(mapListSession),
          pinnedTruncated,
          sessions: listedRows.map(mapListSession),
          nextCursor,
          sortBy,
          archiveStatus: archiveMode,
        };
      }),
      {
        isolationLevel: "read committed",
        ...(readsInPlanFamily(options) ? { planFamily: "session-list" as const } : {}),
      },
    );
  };

  for (let attempt = 1; attempt <= SESSION_LIST_SERIALIZATION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await listInTransaction();
    } catch (error) {
      if (
        !isPostgresSerializationFailure(error) ||
        attempt === SESSION_LIST_SERIALIZATION_MAX_ATTEMPTS
      ) {
        throw error;
      }
      // A 40001 invalidates the complete transaction, not only the statement
      // that happens to surface it. Every list-side write is part of that
      // rolled-back transaction, so retry the whole operation after a short
      // bounded yield without an unbounded request loop or partially committed
      // snapshot.
      await new Promise((resolve) => setTimeout(resolve, attempt * 10));
    }
  }

  throw new Error("unreachable session list retry state");
}

/** Read a session with the caller subject's personal pin projection. */
/** Read failure evidence at the already-authorized detail cursor, never a browser page.
 * Event rows are immutable; the sequence fence keeps these reads coherent even
 * if another turn is accepted while the detail projection is being assembled.
 * Keep this off fleet/list/worker reads. Existing type/turn indexes cover it.
 */
async function sessionFailureDiagnostics(
  db: Database,
  workspaceId: string,
  session: { id: string; lastSequence: number; status: string },
): Promise<Session["failureDiagnostics"]> {
  if (session.status !== "failed") return null;
  const scope = and(
    eq(schema.sessionEvents.workspaceId, workspaceId),
    eq(schema.sessionEvents.sessionId, session.id),
    lte(schema.sessionEvents.sequence, session.lastSequence),
    isNull(schema.sessionEvents.duplicateOfEventId),
    or(
      isNull(schema.sessionEvents.turnAssociation),
      eq(schema.sessionEvents.turnAssociation, "current"),
    ),
  );
  // Transfer only codec-aware prefixes. Cutting an encoded storage scalar
  // directly would show base64 rather than the accepted logical error text.
  const maxChars = 1024;
  const storageChars = sessionTextStoragePrefixChars(maxChars);
  const diagnosticFields = ["error", "message", "detail", "lastRetryableError", "code", "status"];
  const boundedFields = diagnosticFields.flatMap((field) => {
    const scalar = sql`case when jsonb_typeof(${schema.sessionEvents.payload}->${field}::text) = 'string'
      then ${schema.sessionEvents.payload}->>${field}::text else null end`;
    return [
      sql`${field}::text`,
      sql`jsonb_build_object(
      'prefix', left(${scalar}, ${storageChars}), 'chars', char_length(${scalar}),
      'encoded', ${sessionMcpProgressScalarIsEncodedSql(scalar, schema.sessionEvents.payloadCodecVersion)})`,
    ];
  });
  const projectedPayload = sql<Record<string, unknown>>`jsonb_build_object(
    ${sql.join(boundedFields, sql`, `)},
    'providerRecoveryCount', case when jsonb_typeof(${schema.sessionEvents.payload}->'providerRecoveryCount') = 'number'
      and length((${schema.sessionEvents.payload}->'providerRecoveryCount')::text) <= 16
      then ${schema.sessionEvents.payload}->'providerRecoveryCount' else 'null'::jsonb end,
    'quotaScope', case when jsonb_typeof(${schema.sessionEvents.payload}->'quotaScope') = 'string'
      and ${schema.sessionEvents.payload}->>'quotaScope' in ('daily', 'monthly', 'credits', 'quota')
      then ${schema.sessionEvents.payload}->'quotaScope' else 'null'::jsonb end,
    'failureOrigin', case when jsonb_typeof(${schema.sessionEvents.payload}->'failureOrigin') = 'string'
      and ${schema.sessionEvents.payload}->>'failureOrigin' in ('platform', 'customer_provider', 'customer_plan', 'customer_tool_server')
      then ${schema.sessionEvents.payload}->'failureOrigin' else 'null'::jsonb end,
    'providerCondition', case when jsonb_typeof(${schema.sessionEvents.payload}->'providerCondition') = 'string'
      and ${schema.sessionEvents.payload}->>'providerCondition' in ('overloaded', 'unavailable', 'unresponsive', 'rate_limited', 'blocked')
      then ${schema.sessionEvents.payload}->'providerCondition' else 'null'::jsonb end)`;
  const latest = async (type: string) => {
    const [row] = await db
      .select({
        id: schema.sessionEvents.id,
        sequence: schema.sessionEvents.sequence,
        turnId: schema.sessionEvents.turnId,
        occurredAt: schema.sessionEvents.occurredAt,
        codecVersion: schema.sessionEvents.payloadCodecVersion,
        payload: projectedPayload,
      })
      .from(schema.sessionEvents)
      .where(and(scope, eq(schema.sessionEvents.type, type)))
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1);
    if (!row) return null;
    // The closed exhausted-provider-quota marker, failure origin and provider
    // condition are projected only as their literal values, so they add no
    // unbounded text.
    const payload: Record<string, unknown> = {
      providerRecoveryCount: row.payload.providerRecoveryCount,
      ...(typeof row.payload.quotaScope === "string" ? { quotaScope: row.payload.quotaScope } : {}),
      ...(typeof row.payload.failureOrigin === "string"
        ? { failureOrigin: row.payload.failureOrigin }
        : {}),
      ...(typeof row.payload.providerCondition === "string"
        ? { providerCondition: row.payload.providerCondition }
        : {}),
    };
    const truncatedFields: string[] = [];
    for (const field of diagnosticFields) {
      const stored = row.payload[field] as {
        prefix: string | null;
        chars: number | null;
        encoded: boolean;
      };
      const projected = projectSessionTextPrefix(
        stored.prefix,
        stored.chars,
        row.codecVersion,
        stored.encoded,
        maxChars,
      );
      payload[field] = projected.text;
      if (projected.textTruncated || (projected.originalChars ?? 0) > maxChars)
        truncatedFields.push(field);
    }
    // Six 1024-character logical strings remain below 40KiB even when JSON
    // escapes every character as six bytes. Stored values remain untouched.
    payload.projection = { fieldsOnly: true, fieldLimitChars: maxChars, truncatedFields };
    return { ...row, payload, occurredAt: row.occurredAt.toISOString() };
  };
  const turnFailure = await latest("turn.failed");
  const latestStatus = await latest("session.status.changed");
  const statusPayload = latestStatus?.payload as Record<string, unknown> | undefined;
  // Do not associate an earlier failure with a later recorded revival.
  if (
    latestStatus &&
    (!turnFailure || latestStatus.sequence > turnFailure.sequence) &&
    typeof statusPayload?.status === "string" &&
    statusPayload.status !== "failed"
  )
    return null;
  const preClaimFailure =
    statusPayload?.status === "failed" && statusPayload.code === "pre_claim_failure"
      ? latestStatus
      : null;
  const failure =
    preClaimFailure &&
    (!turnFailure ||
      (preClaimFailure.sequence > turnFailure.sequence &&
        (!preClaimFailure.turnId || preClaimFailure.turnId !== turnFailure.turnId)))
      ? preClaimFailure
      : turnFailure;
  if (!failure) return null;
  return {
    eventId: failure.id,
    sequence: failure.sequence,
    turnId: failure.turnId ?? null,
    occurredAt: failure.occurredAt,
    payload: failure.payload,
  };
}

/** A response that never carries the Skill folders passes `skills: "omit"`. */
export async function getSessionForSubject(
  db: Database,
  workspaceId: string,
  sessionId: string,
  subjectId: string,
  relatedSessionAccess: "target" | "root",
  skills: SessionSkillsRead,
): Promise<SessionWithoutSkills | null>;

export async function getSessionForSubject(
  db: Database,
  workspaceId: string,
  sessionId: string,
  subjectId: string,
  relatedSessionAccess?: "target" | "root",
  skills?: "read",
): Promise<Session | null>;

export async function getSessionForSubject(
  db: Database,
  workspaceId: string,
  sessionId: string,
  subjectId: string,
  relatedSessionAccess: "target" | "root" = "root",
  skills: SessionSkillsRead = "read",
): Promise<Session | SessionWithoutSkills | null> {
  return await withSessionReadRls(db, { workspaceId, subjectId }, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        session: sessionReadColumns(skills),
        pin: schema.sessionPins,
        cursor: schema.sessionEventCursors,
      })
      .from(schema.sessions)
      // Status and replay cursor must share one statement snapshot. Otherwise a
      // concurrent revival can pair an old failed row with a new running cursor,
      // causing the browser to skip the very event that would refresh its status.
      .leftJoin(
        schema.sessionEventCursors,
        and(
          eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
          eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
        ),
      )
      .leftJoin(
        schema.sessionPins,
        and(
          eq(schema.sessionPins.workspaceId, workspaceId),
          eq(schema.sessionPins.subjectId, subjectId),
          eq(schema.sessionPins.sessionId, schema.sessions.id),
        ),
      )
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.id, sessionId),
          sql`not exists (
            select 1
            from ${schema.slackInteractions} private_slack_interaction
            where private_slack_interaction.workspace_id = ${schema.sessions.workspaceId}
              and private_slack_interaction.session_reservation_id = ${schema.sessions.rootSessionId}
              and private_slack_interaction.visibility = 'private'
              and private_slack_interaction.owning_subject_id <> ${subjectId}
          )`,
        ),
      )
      .limit(1);
    if (!row) return null;
    if (!row.cursor || row.cursor.accountId !== row.session.accountId) {
      throw new Error(`Session event cursor invariant failed for session ${sessionId}`);
    }
    // mapSessionIfPresent projects the effective policy below, once.
    const handledFailure = (
      await sessionIdsWithHandledFailure(scopedDb, workspaceId, [row.session])
    ).has(sessionId);
    const questionWithAgent = (
      await sessionIdsWithQuestionsWithAgent(scopedDb, workspaceId, [row.session])
    ).has(sessionId);
    const [session] = await withCurrentSessionInputWait(scopedDb, workspaceId, [
      {
        ...row.session,
        ...sessionActivityFromEventCursor(row.cursor, row.session),
        lastSequence: row.cursor.lastSequence,
        meaningfulSequence: row.cursor.lastMeaningfulSequence,
        ...(handledFailure ? { failureHandled: true } : {}),
        ...(questionWithAgent ? { questionWithAgent: true } : {}),
      },
    ]);
    if (!session) throw new Error(`Session event cursor missing for session ${sessionId}`);
    const mcpServers = await sessionMcpServerMetadataForSessions(scopedDb, workspaceId, [
      sessionId,
    ]);
    const failureDiagnostics = await sessionFailureDiagnostics(scopedDb, workspaceId, session);
    const mapped = await mapSessionIfPresent(
      scopedDb,
      session,
      mcpServers.get(sessionId) ?? [],
      mapSessionPin(row.pin),
      mapSessionAttention(session, row.pin),
      mapSessionArchive(row.pin),
      undefined,
      { subjectId },
    );
    if (!mapped) return null;
    const projected = projectSessionForRelatedAccess(
      { ...mapped, failureDiagnostics },
      relatedSessionAccess,
    );
    return skills === "read" ? projected : omitSessionSkills(projected);
  });
}

export async function listSessions(
  db: Database,
  workspaceId: string,
  limit?: number,
): Promise<Session[]>;

export async function listSessions(
  db: Database,
  workspaceId: string,
  options?: ListSessionsOptions,
): Promise<Session[]>;

export async function listSessions(
  db: Database,
  workspaceId: string,
  limitOrOptions: number | ListSessionsOptions = 50,
): Promise<Session[]> {
  const options = typeof limitOrOptions === "number" ? { limit: limitOrOptions } : limitOrOptions;
  const limit = options.limit ?? 50;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const filters: SQL[] = [eq(schema.sessions.workspaceId, workspaceId)];
    if (Object.prototype.hasOwnProperty.call(options, "parentSessionId")) {
      const parentSessionId = options.parentSessionId;
      if (parentSessionId === null) {
        filters.push(isNull(schema.sessions.parentSessionId));
      } else if (parentSessionId !== undefined) {
        filters.push(eq(schema.sessions.parentSessionId, parentSessionId));
      }
    }
    const rows = await scopedDb
      .select(sessionRowWithSkillsColumns)
      .from(schema.sessions)
      .where(and(...filters))
      .orderBy(desc(schema.sessions.createdAt), desc(schema.sessions.id))
      .limit(limit);
    const canonicalRows = await canonicalSessionRowsFromEventCursors(scopedDb, workspaceId, rows);
    const grouped = await sessionMcpServerMetadataForSessions(
      scopedDb,
      workspaceId,
      canonicalRows.map((row) => row.id),
    );
    const controls = await sessionControlProjections(
      scopedDb,
      workspaceId,
      canonicalRows.map((row) => row.id),
    );
    return canonicalRows.flatMap((row) => {
      const control = controls.get(row.id);
      return control ? [mapSession(row, control, grouped.get(row.id) ?? [])] : [];
    });
  });
}

/**
 * Return the model most recently chosen by one human subject in their own
 * workspace sessions. A later subject-initiated turn supersedes the session's
 * creation-time default; sessions with no such turn fall back to sessions.model.
 * Turn timestamp ties use queue position then UUID, and session ties use the
 * immutable session timestamp/UUID. Other subjects' turns never influence the
 * result. The workspace filter remains authoritative under FORCE RLS.
 */
export async function getLatestSessionModelForSubject(
  db: Database,
  workspaceId: string,
  subjectId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb.execute<{ model: string }>(sql`
      select coalesce(latest_subject_turn.model, subject_session.model) as model
      from ${schema.sessions} subject_session
      left join lateral (
        select
          subject_turn.id,
          subject_turn.model,
          subject_turn.position,
          subject_turn.created_at
        from ${schema.sessionTurns} subject_turn
        where subject_turn.workspace_id = ${workspaceId}
          and subject_turn.session_id = subject_session.id
          and subject_turn.initiator_kind = 'subject'
          and subject_turn.initiator_subject_id = ${subjectId}
        order by
          subject_turn.created_at desc,
          subject_turn.position desc,
          subject_turn.id desc
        limit 1
      ) latest_subject_turn on true
      where subject_session.workspace_id = ${workspaceId}
        and subject_session.created_by_kind = 'subject'
        and subject_session.created_by_subject_id = ${subjectId}
      order by
        coalesce(latest_subject_turn.created_at, subject_session.created_at) desc,
        (latest_subject_turn.id is not null) desc,
        subject_session.created_at desc,
        subject_session.id desc,
        latest_subject_turn.position desc nulls last,
        latest_subject_turn.id desc nulls last
      limit 1
    `);
    return rows[0]?.model ?? null;
  });
}
