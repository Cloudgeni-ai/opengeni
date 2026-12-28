import type { ChatClient } from "@opengeni/sdk";
import type {
  ChatSession as Session,
  Session as FullSession,
  OpenGeniClient,
  SessionListEntry,
  SessionListPageOptions,
  SessionListResponse,
  SessionListTotals,
  SiteConversationGroup,
} from "@opengeni/sdk";
import { useCallback, useEffect, useRef } from "react";
import { useOpenGeni, type ClientOverride } from "../provider";
import { usePolledValue } from "./internal";

export type UseWorkspaceSessionsOptions<Client extends ChatClient = OpenGeniClient> =
  ClientOverride<Client> & {
    includeTotals?: boolean | undefined;
    needsYouOnly?: boolean | undefined;
    /** Only read-only sessions moved to the idle-session archive. */
    contentArchivedOnly?: boolean | undefined;
    /** Only workstreams the signed-in person started or messaged. */
    mineOnly?: boolean | undefined;
    /** Compact list records; detail reads remain full sessions. */
    projection?: "summary" | undefined;
    limit?: number | undefined;
    parentSessionId?: string | null | undefined;
    cursor?: string | undefined;
    search?: string | undefined;
    /** Return only the complete personal pinned projection. */
    pinsOnly?: boolean | undefined;
    /** Skip pinned details when the pinned section is loaded separately. */
    includePinned?: boolean | undefined;
    archivedOnly?: boolean | undefined;
    sortBy?: "updatedAt" | "createdAt" | "name" | undefined;
    archiveStatus?: "active" | "archived" | "all" | undefined;
    /**
     * Conversations that run inside a Site: `include` lists them as rows,
     * `group` (root pages) returns them as `siteGroups` instead.
     */
    siteConversations?: "include" | "group" | undefined;
    /**
     * `group` (page reads): runs of one automation are one row, its newest
     * run with `scheduledRuns.count`, and the cursor pages by rows.
     */
    scheduledRuns?: "group" | undefined;
    /** Refresh interval (ms) for fleet/manager views. Off by default. */
    pollIntervalMs?: number | undefined;
    enabled?: boolean | undefined;
    /** Optional shared causal clock invoked when each network read starts. */
    beginRead?: (() => number) | undefined;
  };

export type UseWorkspaceSessionsResult<T extends Session | SessionListEntry = FullSession> = {
  /**
   * All visible rows, with pins first. This preserves the pre-pinning hook
   * contract for consumers that only read `sessions`.
   */
  sessions: T[];
  /** The complete personal pinned section, also present in `sessions`. */
  pinned: T[];
  /** True when the server omitted older pins from its bounded pinned section. */
  pinnedTruncated: boolean;
  totals: SessionListTotals | null;
  /** Complete Site rows for a `group` page; null when not requested or unsupported. */
  siteGroups: SiteConversationGroup[] | null;
  /** True when the server omitted Site rows beyond its bound. */
  siteGroupsTruncated: boolean;
  nextCursor: string | null;
  loading: boolean;
  error: Error | null;
  /** Monotonic revision of accepted authoritative list-page reads. */
  readRevision: number;
  /** Causal generation captured when the accepted network read started. */
  readGeneration: number;
  refresh: () => Promise<void>;
};

/** List the workspace's sessions — the data behind fleet and manager views. */
export function useWorkspaceSessions(
  options: UseWorkspaceSessionsOptions<ChatClient> & { projection: "summary" },
): UseWorkspaceSessionsResult<SessionListEntry>;
export function useWorkspaceSessions(
  options?: UseWorkspaceSessionsOptions & {
    projection?: undefined;
  },
): UseWorkspaceSessionsResult;
export function useWorkspaceSessions(
  options: UseWorkspaceSessionsOptions<ChatClient> & { projection?: undefined },
): UseWorkspaceSessionsResult<Session>;
export function useWorkspaceSessions(
  options: UseWorkspaceSessionsOptions,
): UseWorkspaceSessionsResult<FullSession | SessionListEntry>;
export function useWorkspaceSessions(
  options: UseWorkspaceSessionsOptions<ChatClient>,
): UseWorkspaceSessionsResult<Session | SessionListEntry>;
export function useWorkspaceSessions(
  options: UseWorkspaceSessionsOptions<ChatClient> = {},
): UseWorkspaceSessionsResult<Session | SessionListEntry> {
  const { client, workspaceId } = useOpenGeni(options);
  const { projection } = options;
  const readPage = useCallback(
    async (query: SessionPageQuery): Promise<SessionPage<Session | SessionListEntry>> => {
      if (projection !== "summary") return await client.listSessionPage(workspaceId, query);
      if (client.listSessionSummaryPage)
        return await client.listSessionSummaryPage(workspaceId, query);
      const full = await client.listSessionPage(workspaceId, query);
      const { sessionListEntry } = await import("@opengeni/sdk/session-list-entries");
      return {
        ...full,
        pinned: full.pinned.map(sessionListEntry),
        sessions: full.sessions.map(sessionListEntry),
      };
    },
    [client, workspaceId, projection],
  );
  return useSessionPages(readPage, workspaceId, options);
}

type SessionPageQuery = SessionListPageOptions & { signal?: AbortSignal | undefined };
type SessionPage<T extends Session | SessionListEntry> = Omit<
  SessionListResponse,
  "pinned" | "sessions"
> & { pinned: T[]; sessions: T[] };

/** {@link useWorkspaceSessions} over the given read, which must keep its identity. */
export function useSessionPages<T extends Session | SessionListEntry>(
  readPage: (query: SessionPageQuery) => Promise<SessionPage<T>>,
  workspaceId: string,
  options: Omit<UseWorkspaceSessionsOptions<ChatClient>, "client" | "workspaceId">,
): UseWorkspaceSessionsResult<T> {
  const projection = options.projection;
  const includeTotals = options.includeTotals;
  const needsYouOnly = options.needsYouOnly;
  const contentArchivedOnly = options.contentArchivedOnly;
  const mineOnly = options.mineOnly;
  const limit = options.limit;
  const parentSessionId = options.parentSessionId;
  const cursor = options.cursor;
  const search = options.search;
  const pinsOnly = options.pinsOnly;
  const includePinned = options.includePinned;
  const archivedOnly = options.archivedOnly;
  const sortBy = options.sortBy;
  const archiveStatus = options.archiveStatus;
  const siteConversations = options.siteConversations;
  const scheduledRuns = options.scheduledRuns;
  const enabled = options.enabled ?? true;
  const nextReadRevision = useRef(0);
  const nextReadGeneration = useRef(0);
  const beginRead = options.beginRead;
  const queryKey = [
    workspaceId,
    projection ?? "full",
    includeTotals ? "totals" : "",
    needsYouOnly ? "needs-you" : "",
    contentArchivedOnly ? "read-only" : "",
    mineOnly ? "mine" : "",
    limit ?? "",
    parentSessionId === null ? "null" : (parentSessionId ?? ""),
    cursor ?? "",
    search ?? "",
    pinsOnly ? "1" : "",
    includePinned === false ? "no-pins" : "",
    archivedOnly ? "archived" : "active",
    sortBy ?? "",
    archiveStatus ?? "",
    siteConversations ?? "",
    scheduledRuns ?? "",
  ].join("\u0000");
  const previousQueryKey = useRef(queryKey);
  const queryKeyTransition = previousQueryKey.current !== queryKey;
  useEffect(() => {
    previousQueryKey.current = queryKey;
  }, [queryKey]);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const readGeneration = beginRead?.() ?? ++nextReadGeneration.current;
      const query = {
        ...(includeTotals ? { includeTotals: true } : {}),
        ...(needsYouOnly ? { needsYouOnly: true } : {}),
        ...(contentArchivedOnly ? { contentArchivedOnly: true } : {}),
        ...(mineOnly ? { mineOnly: true } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(search !== undefined ? { search } : {}),
        ...(pinsOnly ? { pinsOnly: true } : {}),
        ...(includePinned === false ? { includePinned: false } : {}),
        ...(archivedOnly ? { archivedOnly: true } : {}),
        ...(sortBy ? { sortBy } : {}),
        ...(archiveStatus ? { archiveStatus } : {}),
        ...(siteConversations ? { siteConversations } : {}),
        ...(scheduledRuns ? { scheduledRuns } : {}),
        signal,
      };
      const page = await readPage(query);
      return {
        queryKey,
        page,
        revision: ++nextReadRevision.current,
        readGeneration,
      };
    },
    [
      beginRead,
      readPage,
      includeTotals,
      needsYouOnly,
      contentArchivedOnly,
      mineOnly,
      limit,
      parentSessionId,
      cursor,
      search,
      pinsOnly,
      includePinned,
      archivedOnly,
      sortBy,
      archiveStatus,
      siteConversations,
      scheduledRuns,
      queryKey,
    ],
  );
  const state = usePolledValue(load, {
    pollIntervalMs: options.pollIntervalMs,
    enabled,
  });
  // usePolledValue drops stale async completions, while the explicit query key
  // also prevents the previous query's cached value from painting for the one
  // render before its loader-change effect clears state.
  const page = state.data?.queryKey === queryKey ? state.data.page : null;
  const pinned = page?.pinned ?? [];
  const ordinary = page?.sessions ?? [];
  return {
    // The old hook returned every visible session. Keep that public behavior
    // while exposing `pinned` separately for the compact section. The API page
    // itself continues to paginate only `ordinary` rows via nextCursor.
    sessions: [...pinned, ...ordinary],
    pinned,
    pinnedTruncated: page?.pinnedTruncated ?? false,
    totals: page?.totals ?? null,
    siteGroups: page?.siteGroups ?? null,
    siteGroupsTruncated: page?.siteGroupsTruncated === true,
    nextCursor: page?.nextCursor ?? null,
    // `usePolledValue` clears the old data and starts the new request in an
    // effect. During that query-key transition render, its old loading flag
    // can still be false; expose loading immediately so consumers do not
    // announce a transient false zero-match result.
    loading:
      enabled &&
      (state.loading ||
        queryKeyTransition ||
        (state.data !== null && state.data.queryKey !== queryKey)),
    error: state.error,
    readRevision: page ? (state.data?.revision ?? 0) : 0,
    readGeneration: page ? (state.data?.readGeneration ?? 0) : 0,
    refresh: state.refresh,
  };
}
