import type { SessionScopeSubjectId } from "@opengeni/contracts";

export type ListSessionsOptions = {
  limit?: number;
  parentSessionId?: string | null;
};

export type SessionListSnapshotCursor = {
  kind: "snapshot";
  snapshotId: string;
  offset: number;
  parentSessionFilter: string;
  search: string | null;
  archiveMode: "active" | "archived" | "all";
  /** Additive filter identity; absent on legacy snapshot cursors. */
  filter?: string;
};

export type SessionListKeysetCursor = {
  /** Xid key for updated ordering, independent of the displayed timestamp. */
  sortXid?: string;
  kind: "keyset";
  /** Absent on v2 cursors, which always used session updatedAt. */
  sortBy?: "updatedAt" | "archivedAt" | "createdAt" | "name";
  /** Decimal cursor generation marker; legacy values restart conservatively. */
  snapshotRevision: string;
  /** Exact PostgreSQL timestamp (including microseconds), or normalized name for name order. */
  sortAt: string;
  id: string;
  parentSessionFilter: string;
  search: string | null;
  archiveMode: "active" | "archived" | "all";
  /** Canonical identity for channel, creator, and time-bound filters. */
  filter?: string;
};

export type SessionListCursor = SessionListSnapshotCursor | SessionListKeysetCursor;

export type SessionListFilterOptions = {
  /** Sessions this viewer may use from this private console Site. */
  siteAccessId?: string;
  /** Sessions created through this published Site, independent of project. */
  originSiteId?: string;
  /**
   * Ordinary discovery omits conversations that run inside a Site. `include`
   * lists them as ordinary rows (search, pins, branches); `group` keeps them
   * out of root rows but counts them in totals and returns `siteGroups`.
   * Presentation only: native ownership and Site RLS still decide access.
   */
  siteConversations?: "include" | "group";
  /** Exact workspace project; null selects unfiled sessions. */
  channelId?: string | null;
  /** Exact frozen creator identity; without a kind, every session the subject created. */
  createdBy?: { kind?: "subject" | "service"; subjectId: string };
  /** Inclusive activity lower bound. */
  updatedFrom?: Date;
  /** Exclusive activity upper bound. */
  updatedBefore?: Date;
  /** Inclusive creation lower bound. */
  createdFrom?: Date;
  /** Exclusive creation upper bound. */
  createdBefore?: Date;
  /** Restrict root pages to workstreams requiring human attention. */
  needsYouOnly?: boolean;
  /** Only sessions moved to the idle-session archive (read-only). */
  contentArchivedOnly?: boolean;
  /**
   * Only workstreams the listing subject started or messaged: a session in
   * the tree was created by them, or they prompted a turn in it directly.
   */
  mineOnly?: boolean;
  /** Exact opaque end-user label pair (both parts). */
  scopeSubjectId?: SessionScopeSubjectId;
  /**
   * Only these sessions (at most {@link SESSION_LIST_MAX_SESSION_IDS}). It
   * narrows the caller's ordinary authorized list and never widens it.
   */
  sessionIds?: readonly string[];
  /** Only runs of this automation: chats the scheduler started for it (migration 1924). */
  scheduledTaskId?: string;
};

/** Upper bound for the session-list `sessionIds` filter. */
export const SESSION_LIST_MAX_SESSION_IDS = 200;

/** A folded automation row counts at most this many runs; beyond it the count is a lower bound. */
export const SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT = 100;

/**
 * Bounds of one project preview read. Together they stay within
 * {@link SESSION_LIST_MAX_SESSION_IDS}, so its chats are one ordinary list read;
 * callers with more projects ask again for the rest.
 */
export const SESSION_PROJECT_PREVIEW_MAX_PROJECTS = 40;
export const SESSION_PROJECT_PREVIEW_MAX_CHATS = 5;
