import {
  SessionScopeSubjectId,
  type SessionStatus,
  WORK_CLAIM_CANONICAL_KEY_MAX_BYTES,
  WORK_CLAIM_DISCOVERY_LIMIT,
  WORK_CLAIM_NAMESPACE_MAX_BYTES,
  WORK_DISCOVERY_QUERY_MAX_CHARS,
  WORK_DISCOVERY_RECENT_HOURS_MAX,
  type WorkClaimSubjectFilter,
  WorkClaimSubjectFilter as WorkClaimSubjectFilterSchema,
  WorkClaimSubjectType,
  normalizeWorkClaimCanonicalKey,
  normalizeWorkClaimNamespace,
  type SessionListCountsRequest,
} from "@opengeni/contracts";
import { SESSION_LIST_COUNTS_MAX_IDS } from "@opengeni/contracts/session-list-counts";
import {
  SESSION_LIST_MAX_SESSION_IDS,
  SESSION_PROJECT_PREVIEW_MAX_CHATS,
  SESSION_PROJECT_PREVIEW_MAX_PROJECTS,
  type SessionDiscoveryCursor,
  decodeSessionListCursor,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

/** The parameters of `view=project_chats`: which projects, and how many chats of each. */
export function sessionProjectChatsQuery(query: Record<string, string>): {
  channelIds: string[];
  limit: number;
} {
  const ids = (query.channelIds ?? "").split(",");
  if (
    ids.length > SESSION_PROJECT_PREVIEW_MAX_PROJECTS ||
    ids.some((id) => !z.string().uuid().safeParse(id).success)
  )
    throw new HTTPException(400, {
      message: `channelIds must be 1 to ${SESSION_PROJECT_PREVIEW_MAX_PROJECTS} comma-separated project ids`,
    });
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(SESSION_PROJECT_PREVIEW_MAX_CHATS)
    .default(SESSION_PROJECT_PREVIEW_MAX_CHATS)
    .safeParse(query.limit);
  if (!limit.success)
    throw new HTTPException(400, {
      message: `limit must be 1 to ${SESSION_PROJECT_PREVIEW_MAX_CHATS} chats per project`,
    });
  return {
    channelIds: [...new Set(ids.map((id) => id.toLowerCase()))],
    limit: limit.data,
  };
}

export function sessionListQuery(
  query: Record<string, string>,
  allowCursor = true,
): {
  originSiteId: string | undefined;
  siteAccessId: string | undefined;
  siteConversations: "include" | "group" | undefined;
  scheduledRuns: "group" | undefined;
  scheduledTaskId: string | undefined;
  limit: string | undefined;
  parentSessionId: string | null | undefined;
  cursor: ReturnType<typeof decodeSessionListCursor> | undefined;
  search: string | undefined;
  pinsOnly: boolean;
  includePinned: boolean;
  includeTotals: boolean;
  counts: SessionListCountsRequest | undefined;
  treeStats: "children" | undefined;
  needsYouOnly: boolean;
  contentArchivedOnly: boolean;
  mineOnly: boolean;
  archivedOnly: boolean;
  sortBy: "updatedAt" | "createdAt" | "name" | "archivedAt" | undefined;
  archiveStatus: "active" | "archived" | "all" | undefined;
  channelId: string | null | undefined;
  createdBy: { kind?: "subject" | "service"; subjectId: string } | undefined;
  updatedFrom: Date | undefined;
  updatedBefore: Date | undefined;
  createdFrom: Date | undefined;
  createdBefore: Date | undefined;
  scopeSubjectId: SessionScopeSubjectId | undefined;
  sessionIds: string[] | undefined;
  hasPageFilters: boolean;
} {
  const parentSessionId = query.parentSessionId;
  const originSiteId = query.originSiteId;
  const siteAccessId = query.siteAccessId;
  if (
    siteAccessId !== undefined &&
    (!z.string().uuid().safeParse(siteAccessId).success || originSiteId !== undefined)
  )
    throw new HTTPException(400, {
      message: "siteAccessId must name one app without an origin filter",
    });
  if (originSiteId !== undefined && !z.string().uuid().safeParse(originSiteId).success)
    throw new HTTPException(400, { message: "originSiteId must be an app id" });
  const siteConversations = query.siteConversations;
  if (siteConversations !== undefined) {
    if (siteConversations !== "include" && siteConversations !== "group")
      throw new HTTPException(400, { message: 'siteConversations must be "include" or "group"' });
    if (!allowCursor)
      throw new HTTPException(400, { message: 'siteConversations requires view="page"' });
    // A Site's own history is already explicit; Site frames never reach this.
    if (originSiteId !== undefined || siteAccessId !== undefined)
      throw new HTTPException(400, {
        message: "siteConversations cannot be combined with an app filter",
      });
    if (
      siteConversations === "group" &&
      (query.parentSessionId !== "null" || query.pinsOnly === "true")
    )
      throw new HTTPException(400, {
        message: 'siteConversations="group" requires a root page (parentSessionId=null)',
      });
    // Archived is a flat list: its Site conversations are ordinary rows.
    if (
      siteConversations === "group" &&
      (query.archiveStatus === "archived" || query.archivedOnly === "true")
    )
      throw new HTTPException(400, {
        message: 'siteConversations="group" cannot list archived sessions; use "include"',
      });
  }
  // "null" = roots only; a uuid = children of that session; anything else is
  // a client error (an unvalidated value would surface as a Postgres uuid cast
  // failure -> 500 rather than an honest 400).
  if (
    parentSessionId !== undefined &&
    parentSessionId !== "null" &&
    !z.string().uuid().safeParse(parentSessionId).success
  ) {
    throw new HTTPException(400, {
      message: 'parentSessionId must be a session id or the literal "null"',
    });
  }
  const rawCursor = allowCursor ? query.cursor : undefined;
  const cursor = rawCursor ? decodeSessionListCursor(rawCursor) : undefined;
  if (rawCursor && !cursor) {
    throw new HTTPException(400, { message: "cursor is invalid" });
  }
  const search = query.search?.trim();
  if (search && search.length > 200) {
    throw new HTTPException(400, {
      message: "search must be at most 200 characters",
    });
  }
  if (query.pinsOnly !== undefined && query.pinsOnly !== "true") {
    throw new HTTPException(400, {
      message: 'pinsOnly must be the literal "true"',
    });
  }
  const pinsOnly = query.pinsOnly === "true";
  if (query.includePinned !== undefined && !["true", "false"].includes(query.includePinned)) {
    throw new HTTPException(400, { message: 'includePinned must be "true" or "false"' });
  }
  const includePinned = query.includePinned !== "false";
  for (const key of ["includeTotals", "needsYouOnly", "contentArchivedOnly", "mineOnly"]) {
    if (query[key] !== undefined && !["true", "false"].includes(query[key]!))
      throw new HTTPException(400, { message: `${key} must be "true" or "false"` });
  }
  const includeTotals = query.includeTotals === "true";
  const needsYouOnly = query.needsYouOnly === "true";
  const contentArchivedOnly = query.contentArchivedOnly === "true";
  const mineOnly = query.mineOnly === "true";
  if (includeTotals && (!allowCursor || (parentSessionId !== "null" && !pinsOnly)))
    throw new HTTPException(400, { message: "includeTotals requires a root page" });
  if (needsYouOnly && !allowCursor)
    throw new HTTPException(400, { message: 'needsYouOnly requires view="page"' });
  if (mineOnly && !allowCursor)
    throw new HTTPException(400, { message: 'mineOnly requires view="page"' });
  // Folding is a page shape: only a page can say it folded (its receipt).
  if (query.scheduledRuns !== undefined && query.scheduledRuns !== "group")
    throw new HTTPException(400, { message: 'scheduledRuns must be "group"' });
  const scheduledRuns = query.scheduledRuns === "group" ? ("group" as const) : undefined;
  if (scheduledRuns && !allowCursor)
    throw new HTTPException(400, { message: 'scheduledRuns requires view="page"' });
  const scheduledTaskId = query.scheduledTaskId;
  // Only a page echoes the filter, which tells a caller it was applied.
  if (scheduledTaskId !== undefined && !allowCursor)
    throw new HTTPException(400, { message: 'scheduledTaskId requires view="page"' });
  if (scheduledTaskId !== undefined && !z.string().uuid().safeParse(scheduledTaskId).success)
    throw new HTTPException(400, { message: "scheduledTaskId must be an automation id" });
  if (pinsOnly && !includePinned) {
    throw new HTTPException(400, { message: "pinsOnly requires includePinned" });
  }
  if (query.archivedOnly !== undefined && query.archivedOnly !== "true") {
    throw new HTTPException(400, { message: 'archivedOnly must be the literal "true"' });
  }
  const archivedOnly = query.archivedOnly === "true";
  const sortBy = z
    .enum(["updatedAt", "createdAt", "name", "archivedAt"])
    .optional()
    .safeParse(query.sortBy);
  const archiveStatus = z
    .enum(["active", "archived", "all"])
    .optional()
    .safeParse(query.archiveStatus);
  if (!sortBy.success || !archiveStatus.success) {
    throw new HTTPException(400, { message: "Invalid session sortBy or archiveStatus" });
  }
  // Only archived chats have an archive date to sort by.
  if (sortBy.data === "archivedAt" && archiveStatus.data !== "archived" && !archivedOnly) {
    throw new HTTPException(400, {
      message: 'sortBy "archivedAt" requires archiveStatus "archived"',
    });
  }
  if (archivedOnly && archiveStatus.data !== undefined && archiveStatus.data !== "archived") {
    throw new HTTPException(400, { message: "archivedOnly conflicts with archiveStatus" });
  }
  if (pinsOnly && archiveStatus.data === "archived") {
    throw new HTTPException(400, { message: "pinsOnly cannot be combined with archived status" });
  }
  const channelId = query.channelId;
  if (
    channelId !== undefined &&
    channelId !== "null" &&
    !z.string().uuid().safeParse(channelId).success
  ) {
    throw new HTTPException(400, {
      message: 'channelId must be a channel id or the literal "null"',
    });
  }
  const createdByKind = query.createdByKind;
  const createdBySubjectId = query.createdBySubjectId;
  // A kind alone names no creator. A subject id alone matches every session
  // that subject created, whichever kind it was frozen as.
  if (createdByKind !== undefined && createdBySubjectId === undefined) {
    throw new HTTPException(400, {
      message: "createdByKind requires createdBySubjectId",
    });
  }
  if (createdByKind !== undefined && createdByKind !== "subject" && createdByKind !== "service") {
    throw new HTTPException(400, {
      message: 'createdByKind must be "subject" or "service"',
    });
  }
  if (
    createdBySubjectId !== undefined &&
    (createdBySubjectId.trim().length < 1 || createdBySubjectId.length > 1_024)
  ) {
    throw new HTTPException(400, {
      message: "createdBySubjectId must be between 1 and 1024 characters",
    });
  }
  const parseDateBound = (name: string): Date | undefined => {
    const raw = query[name];
    if (raw === undefined) return undefined;
    const parsed = z.string().datetime({ offset: true }).safeParse(raw);
    if (!parsed.success) {
      throw new HTTPException(400, { message: `${name} must be an ISO-8601 timestamp` });
    }
    // Date-backed filters must not silently round accepted microseconds to an
    // earlier boundary. Clients can use any ISO offset with at most 3 decimals.
    if (/\.\d{4,}/.test(parsed.data)) {
      throw new HTTPException(400, { message: `${name} supports at most millisecond precision` });
    }
    return new Date(parsed.data);
  };
  const updatedFrom = parseDateBound("updatedFrom");
  const updatedBefore = parseDateBound("updatedBefore");
  const createdFrom = parseDateBound("createdFrom");
  const createdBefore = parseDateBound("createdBefore");
  if (updatedFrom && updatedBefore && updatedFrom >= updatedBefore) {
    throw new HTTPException(400, { message: "updatedFrom must be earlier than updatedBefore" });
  }
  if (createdFrom && createdBefore && createdFrom >= createdBefore) {
    throw new HTTPException(400, { message: "createdFrom must be earlier than createdBefore" });
  }
  // The opaque end-user label filter is an exact pair: one half alone is a
  // client error rather than a silently unfiltered list.
  if (query.endUserSource !== undefined || query.endUserId !== undefined) {
    throw new HTTPException(400, {
      message: "Use canonical scopeSubjectId, not an external-user label",
    });
  }
  let scopeSubjectId: SessionScopeSubjectId | undefined;
  if (query.scopeSubjectId !== undefined) {
    const parsedEndUser = SessionScopeSubjectId.safeParse(query.scopeSubjectId);
    if (!parsedEndUser.success) {
      throw new HTTPException(400, {
        message: "scopeSubjectId must be a canonical user subject",
      });
    }
    scopeSubjectId = parsedEndUser.data;
  }
  // Comma-separated; one id per value keeps 200 ids within ordinary URL limits.
  let sessionIds: string[] | undefined;
  if (query.sessionIds !== undefined) {
    if (!allowCursor) throw new HTTPException(400, { message: 'sessionIds requires view="page"' });
    const ids = query.sessionIds.split(",");
    if (
      ids.length > SESSION_LIST_MAX_SESSION_IDS ||
      ids.some((id) => !z.string().uuid().safeParse(id).success)
    )
      throw new HTTPException(400, {
        message: `sessionIds must be 1 to ${SESSION_LIST_MAX_SESSION_IDS} comma-separated session ids`,
      });
    sessionIds = [...new Set(ids.map((id) => id.toLowerCase()))];
  }
  const hasPageFilters =
    needsYouOnly ||
    contentArchivedOnly ||
    mineOnly ||
    sessionIds !== undefined ||
    originSiteId !== undefined ||
    siteAccessId !== undefined ||
    channelId !== undefined ||
    createdBySubjectId !== undefined ||
    updatedFrom !== undefined ||
    updatedBefore !== undefined ||
    createdFrom !== undefined ||
    createdBefore !== undefined ||
    scopeSubjectId !== undefined ||
    scheduledTaskId !== undefined;
  if (pinsOnly && !allowCursor) {
    throw new HTTPException(400, { message: 'pinsOnly requires view="page"' });
  }
  if (pinsOnly && (rawCursor || parentSessionId !== undefined || search || hasPageFilters)) {
    throw new HTTPException(400, {
      message: "pinsOnly cannot be combined with cursor, parentSessionId, search, or filters",
    });
  }
  if (pinsOnly && archivedOnly) {
    throw new HTTPException(400, { message: "pinsOnly cannot be combined with archivedOnly" });
  }
  return {
    limit: query.limit,
    originSiteId,
    siteAccessId,
    siteConversations,
    scheduledRuns,
    scheduledTaskId,
    parentSessionId:
      parentSessionId === undefined
        ? undefined
        : parentSessionId === "null"
          ? null
          : parentSessionId,
    cursor,
    search: search || undefined,
    pinsOnly,
    includePinned,
    includeTotals,
    counts: sessionListCountsQuery(query, includeTotals),
    treeStats: query.treeStats === "children" ? query.treeStats : undefined,
    needsYouOnly,
    contentArchivedOnly,
    mineOnly,
    archivedOnly,
    sortBy: sortBy.data,
    archiveStatus: archiveStatus.data,
    channelId: channelId === undefined ? undefined : channelId === "null" ? null : channelId,
    createdBy: createdBySubjectId
      ? {
          ...(createdByKind ? { kind: createdByKind } : {}),
          subjectId: createdBySubjectId,
        }
      : undefined,
    updatedFrom,
    updatedBefore,
    createdFrom,
    createdBefore,
    scopeSubjectId,
    sessionIds,
    hasPageFilters,
  };
}

/** Counts take the place of totals, so only a page that asks for totals has them. */
function sessionListCountsQuery(
  query: Record<string, string>,
  includeTotals: boolean,
): SessionListCountsRequest | undefined {
  const { counts } = query;
  if (query.treeStats !== undefined && query.treeStats !== "children")
    throw new HTTPException(400, { message: 'treeStats must be "children"' });
  if (counts === undefined) return undefined;
  if (counts !== "all" && counts !== "changed")
    throw new HTTPException(400, { message: 'counts must be "all" or "changed"' });
  if (!includeTotals) throw new HTTPException(400, { message: "counts requires includeTotals" });
  if (counts === "all") return counts;
  const after = z.string().datetime().safeParse(query.countsAfter);
  if (!after.success)
    throw new HTTPException(400, { message: "countsAfter must come from an earlier answer" });
  const ids = (name: "countsChanged" | "countsTrees") => {
    const listed = query[name] ? query[name].split(",") : [];
    if (listed.some((id) => !z.string().uuid().safeParse(id).success))
      throw new HTTPException(400, { message: `${name} must be comma-separated session ids` });
    return [...new Set(listed.map((id) => id.toLowerCase()))];
  };
  const request = {
    after: after.data,
    changed: ids("countsChanged"),
    trees: ids("countsTrees"),
  };
  if (request.changed.length + request.trees.length > SESSION_LIST_COUNTS_MAX_IDS)
    throw new HTTPException(400, {
      message: `counts names at most ${SESSION_LIST_COUNTS_MAX_IDS} sessions; read "all" instead`,
    });
  return request;
}

export type AgentTopologyCursorEnvelope = {
  cursor: SessionDiscoveryCursor;
  parentSessionId: string | null | "all";
  rootSessionId: string | null;
  query: string | null;
  statuses: SessionStatus[];
  activeOnly: boolean;
  recentHours: number | null;
  subject: WorkClaimSubjectFilter | null;
  claimLimit: number | null;
};

export function encodeAgentTopologyCursor(value: AgentTopologyCursorEnvelope): string {
  return Buffer.from(JSON.stringify({ v: 2, ...value }), "utf8").toString("base64url");
}

function decodeAgentTopologyCursor(value: string): AgentTopologyCursorEnvelope {
  if (value.length > 2_048) {
    throw new HTTPException(400, {
      message: "agent topology cursor is invalid",
    });
  }
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    const legacy = z
      .object({
        v: z.literal(1),
        parentSessionId: z.string().uuid().nullable(),
        search: z.string().max(WORK_DISCOVERY_QUERY_MAX_CHARS).nullable(),
        cursor: z.object({
          orderBy: z.literal("updatedAt"),
          sortRevision: z.string().max(64),
          sortAt: z.string().max(64),
          id: z.string().uuid(),
          snapshotAt: z.string().max(64),
          snapshotRevision: z.string().max(64),
          updatedAfter: z.null(),
        }),
      })
      .safeParse(decoded);
    if (legacy.success) {
      if (legacy.data.search !== null) {
        throw new Error("legacy search cursor is not relevance-fenced");
      }
      const cursor = {
        ...legacy.data.cursor,
        sortRank: null,
        filterHash: null,
      } satisfies SessionDiscoveryCursor;
      return {
        cursor,
        parentSessionId: legacy.data.parentSessionId,
        rootSessionId: null,
        query: null,
        statuses: [],
        activeOnly: false,
        recentHours: null,
        subject: null,
        claimLimit: null,
      };
    }
    const parsed = z
      .object({
        v: z.literal(2),
        parentSessionId: z.union([z.string().uuid(), z.literal("all"), z.null()]),
        rootSessionId: z.string().uuid().nullable(),
        query: z.string().max(WORK_DISCOVERY_QUERY_MAX_CHARS).nullable(),
        statuses: z
          .array(
            z.enum([
              "queued",
              "running",
              "idle",
              "requires_action",
              "recovering",
              "waiting_capacity",
              "failed",
              "cancelled",
            ]),
          )
          .max(8),
        activeOnly: z.boolean(),
        recentHours: z.number().int().positive().max(WORK_DISCOVERY_RECENT_HOURS_MAX).nullable(),
        subject: z
          .object({
            namespace: z.string().min(1).max(WORK_CLAIM_NAMESPACE_MAX_BYTES),
            type: WorkClaimSubjectType,
            canonicalKey: z.string().min(1).max(WORK_CLAIM_CANONICAL_KEY_MAX_BYTES),
          })
          .strict()
          .nullable(),
        claimLimit: z.number().int().positive().max(WORK_CLAIM_DISCOVERY_LIMIT).nullable(),
        cursor: z.object({
          orderBy: z.enum(["updatedAt", "relevance"]),
          sortRank: z.number().int().nonnegative().nullable(),
          sortRevision: z.string().max(64),
          sortAt: z.string().max(64),
          id: z.string().uuid(),
          snapshotAt: z.string().max(64),
          snapshotRevision: z.string().max(64),
          updatedAfter: z.null(),
          filterHash: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .nullable(),
        }),
      })
      .parse(decoded);
    if (
      !/^(?:0|[1-9]\d*)$/.test(parsed.cursor.sortRevision) ||
      !/^(?:0|[1-9]\d*)$/.test(parsed.cursor.snapshotRevision) ||
      BigInt(parsed.cursor.sortRevision) > (1n << 65n) - 1n ||
      BigInt(parsed.cursor.snapshotRevision) > (1n << 65n) - 1n ||
      Number.isNaN(Date.parse(parsed.cursor.sortAt)) ||
      Number.isNaN(Date.parse(parsed.cursor.snapshotAt))
    ) {
      throw new Error("invalid topology cursor fields");
    }
    if (
      (parsed.cursor.orderBy === "relevance" &&
        (parsed.cursor.sortRank === null || parsed.cursor.filterHash === null)) ||
      (parsed.cursor.orderBy === "updatedAt" &&
        (parsed.cursor.sortRank !== null || parsed.cursor.filterHash !== null))
    ) {
      throw new Error("invalid topology cursor relevance fields");
    }
    return parsed;
  } catch {
    throw new HTTPException(400, {
      message: "agent topology cursor is invalid",
    });
  }
}

export function agentTopologyQuery(query: Record<string, string>): {
  limit: number;
  parentSessionId: string | null | undefined;
  rootSessionId: string | undefined;
  query: string | undefined;
  statuses: SessionStatus[] | undefined;
  activeOnly: boolean;
  recentHours: number | undefined;
  subject: WorkClaimSubjectFilter | undefined;
  claimLimit: number | undefined;
  cursor: SessionDiscoveryCursor | undefined;
} {
  const rawLimit = query.limit;
  const limit = rawLimit === undefined ? 25 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HTTPException(400, {
      message: "limit must be an integer between 1 and 100",
    });
  }
  const rawParent = query.parentSessionId;
  if (
    rawParent !== undefined &&
    rawParent !== "null" &&
    !z.string().uuid().safeParse(rawParent).success
  ) {
    throw new HTTPException(400, {
      message: 'parentSessionId must be a session id or the literal "null"',
    });
  }
  const rootSessionId = query.rootSessionId?.trim();
  if (rootSessionId && !z.string().uuid().safeParse(rootSessionId).success) {
    throw new HTTPException(400, { message: "rootSessionId must be a session id" });
  }
  const normalizeSearchQuery = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const canonical = value.normalize("NFKC");
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(canonical)) {
      throw new HTTPException(400, { message: "query must not contain control characters" });
    }
    const normalized = canonical.trim().replace(/\s+/gu, " ").toLowerCase();
    if (!normalized) return undefined;
    if (Array.from(normalized).length > WORK_DISCOVERY_QUERY_MAX_CHARS) {
      throw new HTTPException(400, {
        message: `query must be at most ${WORK_DISCOVERY_QUERY_MAX_CHARS} characters`,
      });
    }
    return normalized;
  };
  const requestedQuery = normalizeSearchQuery(query.query);
  const legacySearch = normalizeSearchQuery(query.search);
  const searchQuery = requestedQuery ?? legacySearch;
  if (requestedQuery && legacySearch && requestedQuery !== legacySearch) {
    throw new HTTPException(400, { message: "query and legacy search must match" });
  }
  const statuses = query.statuses
    ? [
        ...new Set(
          query.statuses
            .split(",")
            .map((status) => status.trim())
            .filter(Boolean),
        ),
      ].sort()
    : [];
  const parsedStatuses = z
    .array(
      z.enum([
        "queued",
        "running",
        "idle",
        "requires_action",
        "recovering",
        "waiting_capacity",
        "failed",
        "cancelled",
      ]),
    )
    .max(8)
    .safeParse(statuses);
  if (!parsedStatuses.success) {
    throw new HTTPException(400, { message: "statuses contains an unsupported lifecycle state" });
  }
  const activeOnly = query.activeOnly === "true";
  if (
    query.activeOnly !== undefined &&
    query.activeOnly !== "true" &&
    query.activeOnly !== "false"
  ) {
    throw new HTTPException(400, { message: "activeOnly must be true or false" });
  }
  const recentHours = query.recentHours === undefined ? undefined : Number(query.recentHours);
  if (
    recentHours !== undefined &&
    (!Number.isSafeInteger(recentHours) ||
      recentHours < 1 ||
      recentHours > WORK_DISCOVERY_RECENT_HOURS_MAX)
  ) {
    throw new HTTPException(400, {
      message: `recentHours must be an integer between 1 and ${WORK_DISCOVERY_RECENT_HOURS_MAX}`,
    });
  }
  const subjectFields = [query.subjectNamespace, query.subjectType, query.subjectKey];
  if (subjectFields.some((value) => value !== undefined) && subjectFields.some((value) => !value)) {
    throw new HTTPException(400, {
      message: "subjectNamespace, subjectType, and subjectKey must be supplied together",
    });
  }
  const parsedSubject = subjectFields.every((value) => value !== undefined)
    ? WorkClaimSubjectFilterSchema.safeParse({
        namespace: normalizeWorkClaimNamespace(query.subjectNamespace!),
        type: query.subjectType,
        canonicalKey: normalizeWorkClaimCanonicalKey(query.subjectKey!),
      })
    : null;
  if (parsedSubject && !parsedSubject.success) {
    throw new HTTPException(400, { message: "exact subject filter is invalid" });
  }
  const subject = parsedSubject?.success ? parsedSubject.data : undefined;
  if (searchQuery && subject) {
    throw new HTTPException(400, { message: "query cannot be combined with an exact subject" });
  }
  const relevanceRequested = Boolean(searchQuery || subject);
  // An explicit root scopes the whole workstream; only an explicit parent
  // narrows it to one level. Ordinary browse still defaults to root sessions.
  const parentSessionId =
    rawParent === undefined
      ? relevanceRequested || Boolean(rootSessionId)
        ? undefined
        : null
      : rawParent === "null"
        ? null
        : rawParent;
  const claimLimit = query.claimLimit === undefined ? undefined : Number(query.claimLimit);
  if (
    claimLimit !== undefined &&
    (!Number.isSafeInteger(claimLimit) || claimLimit < 1 || claimLimit > WORK_CLAIM_DISCOVERY_LIMIT)
  ) {
    throw new HTTPException(400, {
      message: `claimLimit must be an integer between 1 and ${WORK_CLAIM_DISCOVERY_LIMIT}`,
    });
  }
  const envelope = query.cursor ? decodeAgentTopologyCursor(query.cursor) : undefined;
  const expectedEnvelope = {
    parentSessionId: parentSessionId === undefined ? "all" : parentSessionId,
    rootSessionId: rootSessionId ?? null,
    query: searchQuery || null,
    statuses: parsedStatuses.data,
    activeOnly,
    recentHours: recentHours ?? null,
    subject: subject ?? null,
    claimLimit: claimLimit ?? null,
  };
  if (
    envelope &&
    JSON.stringify({
      parentSessionId: envelope.parentSessionId,
      rootSessionId: envelope.rootSessionId,
      query: envelope.query,
      statuses: envelope.statuses,
      activeOnly: envelope.activeOnly,
      recentHours: envelope.recentHours,
      subject: envelope.subject,
      claimLimit: envelope.claimLimit,
    }) !== JSON.stringify(expectedEnvelope)
  ) {
    throw new HTTPException(400, {
      message: "agent topology cursor does not match its filters",
    });
  }
  return {
    limit,
    parentSessionId,
    rootSessionId: rootSessionId || undefined,
    query: searchQuery || undefined,
    statuses: parsedStatuses.data.length > 0 ? parsedStatuses.data : undefined,
    activeOnly,
    recentHours,
    subject,
    claimLimit,
    cursor: envelope?.cursor,
  };
}
