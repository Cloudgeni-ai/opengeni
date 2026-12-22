import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { UUID_PATTERN } from "../column-values";
import { type Database, rawRows } from "../database";
import { isActivityXidToken, normalizeActivityToken } from "../session-activity-xid";
import type {
  SessionListCursor,
  SessionListFilterOptions,
  SessionListKeysetCursor,
} from "./list-options";

export class SessionListCursorError extends Error {
  constructor(message = "session list cursor is invalid") {
    super(message);
    this.name = "SessionListCursorError";
  }
}

export class SessionListCursorExpiredError extends Error {
  constructor(message = "session list cursor snapshot is missing or expired") {
    super(message);
    this.name = "SessionListCursorExpiredError";
  }
}

/**
 * The reserved slot a session-visibility transition leaves behind when it strips
 * a now-`user_private` session identity out of another subject's cached page
 * (migration 0301). Replacing rather than removing the slot keeps snapshot
 * cardinality and every in-flight cursor offset byte-stable; `gen_random_uuid()`
 * never emits the nil UUID, so the slot resolves to no session and the hydration
 * below drops it exactly as it already drops a row RLS hid between pages.
 */
export const SESSION_LIST_SNAPSHOT_REDACTED_SESSION_ID = "00000000-0000-0000-0000-000000000000";

export const SESSION_LIST_SERIALIZATION_MAX_ATTEMPTS = 3;

// A v2 keyset cursor also carries this reserved, never-materialized
// compatibility snapshot identity. An old API replica ignores the unknown v2
// fields, accepts the legacy envelope, and returns the existing typed 410. The
// SDK/browser then rebases instead of surfacing an unrecoverable 400 during a
// rolling deploy.
const SESSION_LIST_KEYSET_LEGACY_SNAPSHOT_ID = "00000000-0000-4000-8000-000000000000";

const SESSION_LIST_CURSOR_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

function isSessionListCursorTimestamp(value: string): boolean {
  const match = SESSION_LIST_CURSOR_TIMESTAMP_PATTERN.exec(value);
  if (!match || match[1] === "0000") return false;
  const millisecondTimestamp = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]!.slice(0, 3)}Z`;
  const parsed = Date.parse(millisecondTimestamp);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === millisecondTimestamp;
}

export function sessionListFilterIdentity(options: SessionListFilterOptions): string {
  const hasChannel = options.channelId !== undefined;
  if (
    !hasChannel &&
    !options.originSiteId &&
    !options.siteAccessId &&
    options.siteConversations !== "include" &&
    !options.createdBy &&
    !options.updatedFrom &&
    !options.updatedBefore &&
    !options.createdFrom &&
    !options.createdBefore &&
    !options.scopeSubjectId &&
    !options.needsYouOnly &&
    !options.contentArchivedOnly &&
    !options.mineOnly &&
    !options.sessionIds &&
    options.scheduledTaskId === undefined
  ) {
    return "all";
  }
  return JSON.stringify([
    ...(options.siteAccessId ? [["siteAccess", options.siteAccessId]] : []),
    ...(options.originSiteId ? [["originSite", options.originSiteId]] : []),
    // `group` returns the same rows as the default; only `include` changes them.
    ...(options.siteConversations === "include" ? [["siteConversations", "include"]] : []),
    hasChannel ? ["channel", options.channelId] : null,
    options.createdBy
      ? ["creator", options.createdBy.kind ?? null, options.createdBy.subjectId]
      : null,
    options.updatedFrom ? ["updatedFrom", options.updatedFrom.toISOString()] : null,
    options.updatedBefore ? ["updatedBefore", options.updatedBefore.toISOString()] : null,
    options.createdFrom ? ["createdFrom", options.createdFrom.toISOString()] : null,
    options.createdBefore ? ["createdBefore", options.createdBefore.toISOString()] : null,
    options.scopeSubjectId ? ["scopeSubjectId", options.scopeSubjectId] : null,
    ...(options.needsYouOnly ? [["needsYouOnly", true]] : []),
    ...(options.contentArchivedOnly ? [["contentArchivedOnly", true]] : []),
    ...(options.mineOnly ? [["mineOnly", true]] : []),
    ...(options.scheduledTaskId !== undefined
      ? [["scheduledTaskId", options.scheduledTaskId]]
      : []),
    // Not the fold (scheduledRuns): folded and unfolded pages share one keyset
    // order, so a cursor carries over between them, and between API versions
    // during a rollout. A reader that folds groups whatever runs it is given.
    // A digest keeps continuation cursors short for a 200-id selection.
    ...(options.sessionIds
      ? [
          [
            "sessionIds",
            createHash("sha256")
              .update([...new Set(options.sessionIds)].sort().join(","))
              .digest("hex"),
          ],
        ]
      : []),
  ]);
}

/** Opaque, URL-safe cursor encoding for bounded session-list pagination. */
export function encodeSessionListCursor(cursor: SessionListCursor): string {
  return Buffer.from(
    JSON.stringify(
      cursor.kind === "keyset"
        ? {
            version: 4,
            sortBy: cursor.sortBy ?? "updatedAt",
            // Preserve the old cursor envelope until every pre-v2 replica has
            // rolled away. It resolves only to the typed expiry/rebase path.
            snapshotId: SESSION_LIST_KEYSET_LEGACY_SNAPSHOT_ID,
            offset: 0,
            snapshotRevision: cursor.snapshotRevision,
            ...(cursor.sortXid !== undefined ? { sortXid: cursor.sortXid } : {}),
            sortAt: cursor.sortAt,
            id: cursor.id,
            parentSessionFilter: cursor.parentSessionFilter,
            search: cursor.search,
            archiveMode: cursor.archiveMode,
            filter: cursor.filter ?? "all",
          }
        : {
            snapshotId: cursor.snapshotId,
            offset: cursor.offset,
            parentSessionFilter: cursor.parentSessionFilter,
            search: cursor.search,
            archiveMode: cursor.archiveMode,
            ...(cursor.filter ? { filter: cursor.filter } : {}),
          },
    ),
  ).toString("base64url");
}

/** Decode and validate a cursor before it reaches any SQL predicate. */
export function decodeSessionListCursor(value: string): SessionListCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      version?: unknown;
      sortBy?: unknown;
      snapshotId?: unknown;
      offset?: unknown;
      snapshotRevision?: unknown;
      sortXid?: unknown;
      sortAt?: unknown;
      id?: unknown;
      parentSessionFilter?: unknown;
      search?: unknown;
      archiveMode?: unknown;
      filter?: unknown;
    };
    const parentSessionFilter = parsed.parentSessionFilter;
    const search = parsed.search;
    const archiveMode = parsed.archiveMode ?? "active";
    const filter = parsed.filter ?? "all";
    const filtersAreValid =
      (parentSessionFilter === "all" ||
        parentSessionFilter === "null" ||
        (typeof parentSessionFilter === "string" && UUID_PATTERN.test(parentSessionFilter))) &&
      (search === null || (typeof search === "string" && search.length <= 200)) &&
      (archiveMode === "active" ||
        archiveMode === "archived" ||
        (parsed.version === 4 && archiveMode === "all")) &&
      typeof filter === "string" &&
      filter.length <= 2_048;
    if (!filtersAreValid) return null;

    if (parsed.version === 2 || parsed.version === 3 || parsed.version === 4) {
      const sortBy =
        parsed.version === 4 ? parsed.sortBy : parsed.version === 3 ? "archivedAt" : "updatedAt";
      if (
        !["updatedAt", "createdAt", "name", "archivedAt"].includes(sortBy as string) ||
        (sortBy === "archivedAt" && archiveMode !== "archived") ||
        typeof parsed.snapshotRevision !== "string" ||
        typeof parsed.sortAt !== "string" ||
        (sortBy !== "name" && !isSessionListCursorTimestamp(parsed.sortAt)) ||
        (sortBy === "name" &&
          (parsed.sortAt.length > 10_000 || parsed.sortAt.includes("\u0000"))) ||
        typeof parsed.id !== "string" ||
        !UUID_PATTERN.test(parsed.id)
      ) {
        return null;
      }
      if (
        parsed.sortXid !== undefined &&
        (typeof parsed.sortXid !== "string" ||
          BigInt(normalizeActivityToken(parsed.sortXid, "cursor sort xid")) >= 1n << 64n)
      )
        return null;
      if (
        isActivityXidToken(parsed.snapshotRevision) &&
        sortBy === "updatedAt" &&
        parsed.sortXid === undefined
      )
        return null;
      return {
        kind: "keyset",
        ...(parsed.version !== 2
          ? { sortBy: sortBy as NonNullable<SessionListKeysetCursor["sortBy"]> }
          : {}),
        snapshotRevision: normalizeSessionActivityRevision(
          parsed.snapshotRevision,
          "cursor snapshot revision",
        ),
        ...(parsed.sortXid !== undefined
          ? { sortXid: normalizeActivityToken(String(parsed.sortXid), "cursor sort xid") }
          : {}),
        sortAt: parsed.sortAt,
        id: parsed.id,
        parentSessionFilter: parentSessionFilter as string,
        search: search as string | null,
        archiveMode,
        filter,
      };
    }

    if (parsed.version !== undefined) return null;
    const offset = parsed.offset;
    if (
      typeof parsed.snapshotId !== "string" ||
      !UUID_PATTERN.test(parsed.snapshotId) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      return null;
    }
    return {
      kind: "snapshot",
      snapshotId: parsed.snapshotId,
      offset,
      parentSessionFilter: parentSessionFilter as string,
      search: search as string | null,
      archiveMode,
      filter,
    };
  } catch {
    return null;
  }
}

/** Bounded global TTL cleanup, isolated from serializable member list reads. */
export async function reapExpiredSessionListSnapshots(db: Database, limit = 500): Promise<number> {
  const rows = await rawRows<{ deleted_count: number | string }>(
    db,
    sql`select opengeni_private.reap_expired_session_list_snapshots(${limit}) as deleted_count`,
  );
  return Number(rows[0]?.deleted_count ?? 0);
}

export function normalizeSessionActivityRevision(value: string, label: string): string {
  return normalizeActivityToken(value, label);
}
