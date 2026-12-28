import { z } from "zod";
import * as primitives from "../primitives";
import { SessionAvatar } from "../bots";
import { defineSchema } from "../define-schema";
import { SessionAutomationWaitSummary } from "../event-triggers";
import { defineSkillContractSchema } from "../installed-skills/session-skills";
import { ReasoningEffort } from "../reasoning-effort";
import { SESSION_ACTIVITIES } from "../session-activity";
import { SessionStatus } from "../session-topology-primitives";
import { SessionScopeSubjectId } from "./authorization";
import { SessionTurnStatus } from "./lifecycle";
import { SessionListCounts } from "./list-counts";
import { Session } from "./sessions";

export type SessionSummary = Session;

/** Content-free complete root discovery metadata, independent of page size. */
export const SessionListTotals = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    needsYouCount: primitives.nonnegativeInteger,
    groups: z.array(
      z.object({
        channelId: primitives.nullableUuid,
        total: primitives.nonnegativeInteger,
        /**
         * Active, unpinned top-level chats in the group: what its page
         * (`channelId`) lists of active chats with the same filters, except
         * that each automation run counts on its own and Site conversations
         * count one by one when `siteConversations` lists them. Archived chats
         * never count, whatever the page lists. `total` also counts sub-agent
         * chats. Absent from older servers.
         */
        chats: z.number().int().nonnegative().optional(),
        /**
         * Only with `scheduledRuns: "group"`: the rows its page lists when it
         * folds runs, which is `chats` with each automation's runs counted
         * once. Absent otherwise, and from older servers.
         */
        foldedChats: z.number().int().nonnegative().optional(),
        attention: primitives.nonnegativeInteger,
        attentionSince: z.string().datetime().nullable(),
        failed: primitives.nonnegativeInteger,
        active: primitives.nonnegativeInteger,
        queued: primitives.nonnegativeInteger,
        unread: primitives.nonnegativeInteger,
        activeWork: primitives.nonnegativeInteger,
        /** Idle sessions parked on their own wake-up; already included in `active`. */
        waiting: z.number().int().nonnegative().optional(),
      }),
    ),
  }),
);

export type SessionListTotals = z.infer<typeof SessionListTotals>;

/**
 * One Site row in one project, for a rail that shows Sites as rows: a Site
 * with this viewer's conversations, created by a chat the viewer lists, or
 * opened by the viewer. Counts cover the complete authorized, unpinned set in
 * the requested archive scope independent of page size; never a guess from
 * loaded rows.
 */
export const SiteConversationGroup = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    siteId: primitives.uuid,
    channelId: primitives.nullableUuid,
    /** The Site's current title when the viewer can read it, else its creation label. */
    title: primitives.string,
    /** Root conversations in the group; 0 for a Site with none yet. */
    conversations: primitives.nonnegativeInteger,
    /** When the Site last got a new published version (creation is the first); for a viewer who cannot read the Site, when its first conversation here started. Its conversations, the chats that made it and opening it never move it. */
    updatedAt: primitives.dateTime,
    /** Creation time of the group's newest conversation, else of the Site. */
    createdAt: primitives.dateTime,
    /** The same status counts as a project total, over the group's trees. */
    total: primitives.nonnegativeInteger,
    attention: primitives.nonnegativeInteger,
    attentionSince: z.string().datetime().nullable(),
    failed: primitives.nonnegativeInteger,
    active: primitives.nonnegativeInteger,
    queued: primitives.nonnegativeInteger,
    waiting: primitives.nonnegativeInteger,
    unread: primitives.nonnegativeInteger,
    activeWork: primitives.nonnegativeInteger,
    /** This person pinned the Site in their sidebar. Absent when not pinned. */
    pinned: z.literal(true).optional(),
    pinnedAt: z.string().datetime().nullable().optional(),
    /** The app's icon. Absent when it has none, or the viewer cannot read the app. */
    get avatar() {
      return SessionAvatar.optional();
    },
  }),
);

export type SiteConversationGroup = z.infer<typeof SiteConversationGroup>;

/**
 * The canonical session-list page. Pinned rows are returned separately and are
 * excluded from `sessions`, so a cursor can page ordinary recency rows without
 * duplicating a pin. The newest 100 matching pins are returned, ordered by
 * pinnedAt DESC, id DESC; `pinnedTruncated` makes an older-pin omission
 * explicit. Pins are filtered by the same parent/search predicates as ordinary
 * rows.
 */
export const SessionListResponse = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    pinned: z.array(Session),
    filtersApplied: z.literal(true).optional(),
    /** Explicit receipt: older servers may acknowledge other filters only. */
    needsYouOnly: z.literal(true).optional(),
    /** Explicit receipt for the read-only (archived idle session) filter. */
    contentArchivedOnly: z.literal(true).optional(),
    /** Explicit receipt for the started-or-messaged-by-you filter. */
    mineOnly: z.literal(true).optional(),
    /** Explicit receipt for the `sessionIds` selection; older servers ignore it. */
    sessionIdsApplied: z.literal(true).optional(),
    totals: SessionListTotals.optional(),
    /** Instead of `totals`, for a request with `counts` on a plain active root page. */
    counts: SessionListCounts.optional(),
    /** Effective server ordering; name uses ASCII-space trim, ASCII case fold,
     * UTF-8 byte order, then id ASC. Date keys and their id ties use DESC. */
    sortBy: z.enum(["updatedAt", "createdAt", "name", "archivedAt"]).optional(),
    archiveStatus: z.enum(["active", "archived", "all"]).optional(),
    originSiteId: primitives.optionalUuid,
    /** Receipt for the `scheduledTaskId` filter; older servers ignore the filter. */
    scheduledTaskId: z.string().optional(),
    /**
     * Receipt for `siteConversations`. `include` lists Site conversations as
     * ordinary rows; `group` keeps them out of the rows and returns
     * `siteGroups` instead. Absent: they are omitted, as before.
     */
    siteConversations: z.enum(["include", "group"]).optional(),
    /** Complete Site rows for a `group` root page, newest activity first. */
    siteGroups: z.array(SiteConversationGroup).optional(),
    /** True when Site rows beyond the server bound were omitted. */
    siteGroupsTruncated: z.literal(true).optional(),
    /**
     * Receipt for `scheduledRuns: "group"`: runs of one automation that match
     * the page's filters are one row (its first run in the page's order,
     * placed by its own sort key, with `scheduledRuns` set), and the cursor
     * pages by those rows. Absent: every run is its own row, as before (and
     * from older servers).
     */
    scheduledRuns: z.literal("group").optional(),
    /** True when older matching pins were omitted from this bounded page. */
    pinnedTruncated: primitives.optionalBoolean,
    sessions: z.array(Session),
    nextCursor: primitives.nullableString,
  }),
);

export type SessionListResponse = z.infer<typeof SessionListResponse>;

/**
 * A listed session's newest turn in execution order: the last queued turn,
 * else the turn currently executing, else the most recently finished turn.
 */
export const SessionListLatestTurn = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    id: primitives.uuid,
    status: SessionTurnStatus,
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
  }),
);

export type SessionListLatestTurn = z.infer<typeof SessionListLatestTurn>;

/** Compact list-only records; full Session and SessionSummary contracts are unchanged. */
export const SessionListEntry = /* @__PURE__ */ defineSkillContractSchema(() =>
  Session.pick({
    id: true,
    workspaceId: true,
    accountId: true,
    status: true,
    activeTurnId: true,
    backgroundCommandActivity: true,
    hasSchedules: true,
    hasUpcomingSchedules: true,
    waitingForEvents: true,
    automationWait: true,
    title: true,
    titleSource: true,
    description: true,
    avatar: true,
    agentId: true,
    createdBy: true,
    channelId: true,
    parentSessionId: true,
    rootSessionId: true,
    effectiveControl: true,
    inputWait: true,
    waitingOn: true,
    lastSequence: true,
    pinned: true,
    pinnedAt: true,
    pinVersion: true,
    unread: true,
    failureHandled: true,
    questionWithAgent: true,
    activelyWorking: true,
    attentionVersion: true,
    archived: true,
    archivedAt: true,
    importedArchive: true,
    retention: true,
    archiveVersion: true,
    treeStats: true,
    requiresActionSince: true,
    scheduledRuns: true,
    awaitingConnectionSince: true,
    admissionBlock: true,
    createdAt: true,
    updatedAt: true,
  }).extend({
    displayTitle: primitives.string,
    renameSeed: primitives.string,
    /**
     * The automation named in `metadata.scheduledTaskId`. On a
     * `scheduledRuns: "group"` page, set only for chats the scheduler started
     * for that automation (its runs); null for any other chat.
     */
    scheduledTaskId: primitives.nullableString,
    siteOrigin: z.object({ siteId: primitives.uuid, title: primitives.string }).nullable(),
    /**
     * Display-only model and reasoning effort for compact rows: the latest
     * started turn's policy, or the session's stored defaults when an explicit
     * settings change is newer or no turn has started. A row projected from a
     * full Session (the SDK fallback for older servers) carries that session's
     * effective model instead. Detail reads remain authoritative for the
     * composer default; never use these fields to choose a model.
     */
    model: z.string().min(1).optional(),
    reasoningEffort: ReasoningEffort.optional(),
    /**
     * Null when the session has no turn. Absent from older servers and from
     * rows the SDK projects from full sessions; read turns for those.
     */
    latestTurn: SessionListLatestTurn.nullable().optional(),
    /**
     * What the chat is doing, from `sessionActivity()` over this row's
     * status, effectiveControl and waits: a paused chat reads `paused`
     * even while a turn is held for Resume. Absent from older servers; a
     * client that patches those fields live derives it again.
     */
    activity: z.enum(SESSION_ACTIVITIES).optional(),
  }),
);

export type SessionListEntry = z.infer<typeof SessionListEntry>;

export const SessionListEntryResponse = /* @__PURE__ */ defineSkillContractSchema(() =>
  SessionListResponse.omit({ pinned: true, sessions: true }).extend({
    projection: z.literal("summary"),
    pinned: z.array(SessionListEntry),
    sessions: z.array(SessionListEntry),
  }),
);

export type SessionListEntryResponse = z.infer<typeof SessionListEntryResponse>;

/**
 * The newest chats of several projects (`view=project_chats`), in the order
 * asked for. Each project's rows are the first of its own list with
 * `parentSessionId=null`, `scheduledRuns=group` and `includePinned=false`.
 */
export const SessionProjectChatsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** False: not offered here (yet) or to this caller; list each project instead. */
    available: z.boolean(),
    projects: z.array(
      z.object({
        channelId: z.string().uuid(),
        sessions: z.array(SessionListEntry),
        /** Continues the project's own list after these rows; null when it has no more. */
        nextCursor: z.string().nullable(),
      }),
    ),
  }),
);

export type SessionProjectChatsResponse = z.infer<typeof SessionProjectChatsResponse>;

/**
 * Organization session queries may filter a canonical scope subject and lifecycle
 * state. Legacy end-user label filters are rejected.
 */
export const ListOrganizationSessionsQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).optional(),
    scopeSubjectId: SessionScopeSubjectId.optional(),
    endUserSource: z.never().optional(),
    endUserId: z.never().optional(),
    status: SessionStatus.optional(),
  }),
);

export type ListOrganizationSessionsQuery = z.infer<typeof ListOrganizationSessionsQuery>;

/**
 * One page of the organization-wide session list: the sessions of every
 * shared workspace the caller may read, visited in a stable workspace order.
 * Every row carries its `workspaceId`; events, history, and files are read
 * through the ordinary workspace routes. Personal workspaces are never
 * included and private sessions stay invisible to the caller exactly as they
 * are on the workspace list. A page may hold fewer than `limit` rows while
 * `nextCursor` is still set (the server bounds how many workspaces one request
 * visits), so callers follow `nextCursor` until it is null.
 */
export const OrganizationSessionListResponse = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    sessions: z.array(Session),
    nextCursor: primitives.nullableString,
  }),
);

export type OrganizationSessionListResponse = z.infer<typeof OrganizationSessionListResponse>;

// Recursive: the TS type is declared first so the schema annotation can carry
// the FULL recursive shape (a shallow annotation loses type information for
// contracts consumers after one level of nesting).
export type LineageNode = {
  session: SessionSummary;
  children: LineageNode[];
};

export const LineageNode: z.ZodType<LineageNode> = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.lazy(() =>
    z.object({
      session: Session,
      children: z.array(LineageNode),
    }),
  ),
);

export const SessionLineageResponse = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    /** Current schedule relationship for the requested session. */
    sessionHasSchedules: primitives.optionalBoolean,
    /** An active schedule targeting the requested session can still start a run. */
    sessionHasUpcomingSchedules: primitives.optionalBoolean,
    /** An active automation targeting the requested session is waiting for an event. */
    sessionWaitingForEvents: z.boolean().optional(),
    /** What the automations continuing the requested session are waiting for. */
    sessionAutomationWait: SessionAutomationWaitSummary.nullable().optional(),
    ancestors: z.array(Session),
    children: z.array(LineageNode),
    truncated: primitives.boolean.default(false),
  }),
);

export type SessionLineageResponse = z.infer<typeof SessionLineageResponse>;
