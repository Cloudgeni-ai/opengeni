import type { WorkspaceControlEvent, WorkspaceSessionListEvent } from "@opengeni/sdk";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useChannels } from "../../../../hooks/use-channels";
import { useSessionPages } from "../../../../hooks/use-workspace-sessions";
import type { AppContextValue } from "../../../app-context";
import { isPersonalWorkspace } from "../../../lib/managed-self-context";
import type { SessionBranchPage } from "../../../lib/session-branch-cache";
import type { SessionPaginationGroup } from "../../../lib/session-group-pagination";
import { SESSION_GROUP_VISIBLE_STEP } from "../../../lib/session-group-window";
import { SessionListCountsReader } from "../../../lib/session-list-counts";
import {
  type SessionListDirtyScopes,
  invalidateSessionListScopes,
} from "../../../lib/session-list-dirty-scopes";
import type { RailSession, RailSession as Session } from "../../../lib/session-list-entry";
import { sessionPageKey } from "../../../lib/session-pagination";
import type { SessionTreeNode } from "../../../lib/sessions-group";
import { useSiteOpenedListener } from "../../../lib/site-opened";
import { useCanLimitToMe } from "../../../lib/use-can-limit-to-me";
import type { Channel } from "../../../types";
import type { ProjectAudience } from "../channel-create-dialog";
import type { RailContextValue } from "../rail-context";
import type { RailBrowsing } from "./browsing";

export type ChildPageState = SessionBranchPage<Session>;

export const EMPTY_SESSION_IDS: ReadonlySet<string> = new Set();

export const ARCHIVED_SESSION_GROUP: SessionPaginationGroup = {
  key: "archived",
  label: "Archived",
  kind: "archived",
};

export function findSessionTreeNode(
  nodes: readonly SessionTreeNode[],
  sessionId: string | null,
): SessionTreeNode | null {
  if (!sessionId) return null;
  for (const node of nodes) {
    if (node.session.id === sessionId) return node;
    const child = findSessionTreeNode(node.children, sessionId);
    if (child) return child;
  }
  return null;
}

/** The first page of chats, pinned chats and projects, with what refreshes them. */
export function useRailPages({
  browsing,
  rail,
  context,
  workspaceSessionListEvent,
  workspaceControlEvent,
  listHintsAvailable,
  setDirtyScopes,
  knownListSessions,
}: {
  browsing: RailBrowsing;
  rail: RailContextValue;
  context: AppContextValue;
  workspaceSessionListEvent: WorkspaceSessionListEvent | null | undefined;
  workspaceControlEvent: WorkspaceControlEvent | null;
  listHintsAvailable: boolean;
  setDirtyScopes: Dispatch<SetStateAction<SessionListDirtyScopes>>;
  knownListSessions: RefObject<ReadonlyMap<string, RailSession>>;
}) {
  const {
    search,
    browseGroupBy,
    browseSortBy,
    browseStatusPreference,
    mineOnly,
    needsYouOnly,
    browseStatus,
    hierarchyMode,
    appRows,
    channelMode,
  } = browsing;

  const [archivedSiteIds, setArchivedSiteIds] = useState<ReadonlySet<string>>(() => new Set());
  const { client } = context;
  const listReader = useMemo(
    () =>
      new SessionListCountsReader((query) =>
        client.listSessionSummaryPage(rail.workspaceId, query),
      ),
    [client, rail.workspaceId],
  );
  // Before the pages below read, whose effects follow this one.
  useEffect(() => listReader.setHinted(listHintsAvailable), [listReader, listHintsAvailable]);
  const rootPage = useSessionPages(listReader.readRootPage, rail.workspaceId, {
    // Project windows are fetched independently. Keep discovery to one display
    // step instead of hydrating hidden workstreams a second time.
    limit:
      channelMode && hierarchyMode && browseStatus !== "archived" ? SESSION_GROUP_VISIBLE_STEP : 50,
    // Filtered root pins carry exact attention membership beyond treeStats' cap.
    // The separate global pin read still owns the complete shortcut section.
    includePinned: needsYouOnly || !hierarchyMode,
    includeTotals: hierarchyMode && browseStatus !== "archived",
    needsYouOnly,
    mineOnly,
    search,
    ...(hierarchyMode ? { parentSessionId: null } : {}),
    // Sites are rows of their own: their conversations nest under them and
    // arrive as complete Site rows. Search and Archived list them as rows.
    siteConversations:
      appRows && hierarchyMode && browseStatus !== "archived" ? "group" : "include",
    // Runs of one automation are one row; the server folds them so a page is
    // a page of rows. Archived and all-status lists keep every run.
    ...(browseStatus === "active" ? { scheduledRuns: "group" as const } : {}),
    archiveStatus: browseStatus,
    ...(browseStatus === "archived" ? {} : { sortBy: browseSortBy }),
    pollIntervalMs: listHintsAvailable ? undefined : 15_000,
    beginRead: context.sessionChannelProjectionAuthority.beginRead,
  });
  // Pins are shortcuts and may point anywhere in a workstream. Fetch their
  // complete global section separately from the root-only hierarchy page; a
  // pinned child must never make either it or its descendants disappear from
  // the actual tree.
  const globalPinPage = useSessionPages(listReader.readPage, rail.workspaceId, {
    limit: 1,
    pinsOnly: true,
    siteConversations: "include",
    includeTotals: !hierarchyMode || browseStatus === "archived",
    pollIntervalMs: listHintsAvailable ? undefined : 15_000,
    beginRead: context.sessionChannelProjectionAuthority.beginRead,
  });
  // Channel edits send a full reconciliation hint. Older servers retain the
  // existing gentle fallback poll.
  const channelsQuery = useChannels({ pollIntervalMs: listHintsAvailable ? undefined : 60_000 });
  const refreshChannels = channelsQuery.refresh;
  const channels = channelsQuery.channels;
  const {
    create: requestCreateChannel,
    update: updateProject,
    remove: removeProject,
    reorder: reorderProjects,
  } = channelsQuery;
  const [channelDialogOpen, setChannelDialogOpen] = useState(false);
  const [channelNameDraft, setChannelNameDraft] = useState("");
  const [channelAudienceDraft, setChannelAudienceDraft] = useState<ProjectAudience>("workspace");
  // Only me projects are offered only where this person may make Only me work:
  // never in a Personal workspace, where everything is theirs anyway.
  const personalRailWorkspace = isPersonalWorkspace(
    context.workspaces?.find((workspace) => workspace.id === rail.workspaceId) ?? null,
    null,
  );
  const canMakeOnlyMeProject = useCanLimitToMe(
    context.client,
    rail.workspaceId,
    channelDialogOpen && !personalRailWorkspace,
  );
  const [projectPendingEdit, setProjectPendingEdit] = useState<Channel | null>(null);
  const [projectPendingDelete, setProjectPendingDelete] = useState<Channel | null>(null);
  const [projectPendingShare, setProjectPendingShare] = useState<Channel | null>(null);
  const [sessionPendingDelete, setSessionPendingDelete] = useState<Session | null>(null);
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const {
    sessions,
    nextCursor,
    loading,
    error,
    readRevision: rootReadRevision,
    readGeneration: rootReadGeneration,
    refresh,
  } = rootPage;
  const {
    pinned: globalPinned,
    loading: globalPinsLoading,
    error: globalPinsError,
    pinnedTruncated: globalPinsTruncated,
    readGeneration: globalPinsReadGeneration,
    refresh: refreshGlobalPins,
  } = globalPinPage;
  const pinned = hierarchyMode ? globalPinned : rootPage.pinned;
  const pinnedTruncated = hierarchyMode ? globalPinsTruncated : rootPage.pinnedTruncated;
  // The hierarchy and its global pinned shortcuts come from separate queries.
  // Every invalidation must refresh both or a pin changed in another tab/device
  // can disappear from the shortcut section until the next polling interval.
  // `countedIds` names the chats behind a refresh of every page, so that the
  // totals need not be counted from all chats again.
  const refreshSessionPages = useCallback(
    async (sessionIds: string[] | null = null, countedIds = sessionIds) => {
      listReader.changed(countedIds);
      // Cross-document invalidations must not restart suspended list polling.
      // Visibility/focus reconciliation below re-reads durable state on return.
      if (document.visibilityState === "hidden") return;
      setDirtyScopes((current) =>
        invalidateSessionListScopes(current, sessionIds, knownListSessions.current),
      );
      await Promise.all([
        refresh(),
        refreshGlobalPins(),
        ...(sessionIds === null ? [refreshChannels()] : []),
      ]);
    },
    [listReader, refresh, refreshGlobalPins, refreshChannels, setDirtyScopes, knownListSessions],
  );
  // A changed filter reads its own pages. It must not take the last event for a
  // new one, which would read every page and project a second time.
  const refreshForEvent = useRef(refreshSessionPages);
  refreshForEvent.current = refreshSessionPages;
  // Opening a Site moves its row: only the grouped root page carries Site rows.
  const refreshSiteRows = useCallback(
    (siteId: string) => {
      // Opening a Site brings it back to the sidebar after an archive.
      setArchivedSiteIds((current) => {
        if (!current.has(siteId)) return current;
        const next = new Set(current);
        next.delete(siteId);
        return next;
      });
      void refresh();
    },
    [refresh],
  );
  useSiteOpenedListener(
    rail.workspaceId,
    refreshSiteRows,
    hierarchyMode && browseStatus !== "archived",
  );
  useEffect(() => {
    if (workspaceSessionListEvent?.workspaceId !== rail.workspaceId) return;
    if (!workspaceSessionListEvent.available) return;
    const { sessionIds, siteSessionIds = [] } = workspaceSessionListEvent;
    // A Site conversation the rail has not loaded sits in a collapsed Site
    // row, whose summary arrives with the root page this always re-reads.
    // Only loaded ones dirty their own branch; none forces a full reload.
    if (sessionIds === null) void refreshForEvent.current();
    else
      void refreshForEvent.current(
        [...sessionIds, ...siteSessionIds.filter((id) => knownListSessions.current.has(id))],
        [...sessionIds, ...siteSessionIds],
      );
  }, [workspaceSessionListEvent, rail.workspaceId, knownListSessions]);
  useEffect(() => {
    if (workspaceControlEvent) void refreshForEvent.current();
  }, [workspaceControlEvent]);
  // Ordinary rows page independently of the complete pinned section. The
  // polled hook owns the shared discovery page. Projects share a workspace
  // continuation; filtered browsing and Archived retain their own cursors.
  const paginationDate = new Date();
  const paginationKey = sessionPageKey(
    rail.workspaceId,
    [
      search,
      hierarchyMode ? "tree" : "search",
      browseGroupBy,
      browseSortBy,
      browseStatusPreference,
      [paginationDate.getFullYear(), paginationDate.getMonth() + 1, paginationDate.getDate()].join(
        "-",
      ),
    ].join("\n"),
  );

  return {
    listReader,
    archivedSiteIds,
    setArchivedSiteIds,
    rootPage,
    globalPinPage,
    channelsQuery,
    refreshChannels,
    channels,
    requestCreateChannel,
    updateProject,
    removeProject,
    reorderProjects,
    channelDialogOpen,
    setChannelDialogOpen,
    channelNameDraft,
    setChannelNameDraft,
    channelAudienceDraft,
    setChannelAudienceDraft,
    canMakeOnlyMeProject,
    projectPendingEdit,
    setProjectPendingEdit,
    projectPendingDelete,
    setProjectPendingDelete,
    projectPendingShare,
    setProjectPendingShare,
    sessionPendingDelete,
    setSessionPendingDelete,
    draggedProjectId,
    setDraggedProjectId,
    dragOverProjectId,
    setDragOverProjectId,
    sessions,
    nextCursor,
    loading,
    error,
    rootReadRevision,
    rootReadGeneration,
    refresh,
    globalPinned,
    globalPinsLoading,
    globalPinsError,
    globalPinsReadGeneration,
    refreshGlobalPins,
    pinned,
    pinnedTruncated,
    refreshSessionPages,
    paginationKey,
  };
}

export type RailPages = ReturnType<typeof useRailPages>;
