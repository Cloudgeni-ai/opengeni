import {
  OpenGeniSessionListCursorError,
  type SessionListEntryResponse as SessionListResponse,
} from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppContextValue } from "../../../app-context";
import { t } from "../../../lib/console-text";
import { creatorPageIdentity } from "../../../lib/creator-initials";
import {
  type SessionPaginationGroup,
  sessionMatchesPaginationGroup,
  sessionPaginationGroupQuery,
  sessionPaginationProjectGroup,
} from "../../../lib/session-group-pagination";
import {
  SESSION_GROUP_DISCLOSURE_SCAN_LIMIT,
  SESSION_GROUP_FOLDED_PAGE_SIZE,
  SESSION_GROUP_VISIBLE_STEP,
  type SessionGroupFillCandidate,
  planSessionGroupFill,
  sameSessionGroupFill,
  sessionGroupDisclosurePlan,
  sessionGroupRowCounter,
  sessionGroupWindowNodes,
  sessionGroupWindowRows,
} from "../../../lib/session-group-window";
import {
  type SessionListDirtyScopes,
  sessionListGroupRevision,
} from "../../../lib/session-list-dirty-scopes";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import {
  activeSessionContinuation,
  emptySessionContinuation,
  mergeSessionContinuation,
  rebaseSessionContinuation,
} from "../../../lib/session-pagination";
import { subscribeToSessionPinChanges } from "../../../lib/session-pins";
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUP_ORDER,
  type SessionForest,
  type SessionRecencyGroup,
  type SessionTreeNode,
} from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { RailBranches } from "./branches";
import type { RailBrowsing } from "./browsing";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import { ARCHIVED_SESSION_GROUP, type RailPages } from "./pages";
import {
  type SessionGroupPaginationProps,
  revealSessionGroupControl,
  sessionGroupSectionId,
} from "./pagination-control";
import type { RailProjectActions } from "./project-actions";
import { type ScheduledRunsReadFilters, withScheduledRunsReadFilters } from "./row-context";
import type { RailSessions } from "./sessions";
import type { RailTree } from "./tree";

/** An expanded group whose rows may fill spare height, and what its next page needs. */ export type RailFillTarget =
  SessionGroupFillCandidate & {
    group: SessionPaginationGroup | null;
    loading: boolean;
    visibleSessionIds: string[];
  };

/** Loading more of a group and what its "show more" row says. */
export function useGroupPagination({
  browsing,
  pages,
  windows,
  overrides,
  merged,
  tree,
  branches,
  context,
  listHintsAvailable,
  dirtyScopes,
  documentForeground,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  merged: RailSessions;
  tree: RailTree;
  branches: RailBranches;
  context: AppContextValue;
  listHintsAvailable: boolean;
  dirtyScopes: SessionListDirtyScopes;
  documentForeground: boolean;
}) {
  const {
    search,
    browseGroupBy,
    browseSortBy,
    mineOnly,
    showEmptyGroups,
    needsYouOnly,
    browseStatus,
    hierarchyMode,
    channelMode,
  } = browsing;
  const {
    channelsQuery,
    refreshChannels,
    listReader,
    nextCursor,
    error,
    rootReadRevision,
    refresh,
    globalPinsError,
    refreshGlobalPins,
  } = pages;
  const {
    paginationIdentity,
    pageGeneration,
    groupWindowMemoryId,
    restoredGroupWindows,
    setGroupWindows,
    fillCountForGroup,
    setArchiveWindowReductions,
    fillHolds,
    baseCountForGroup,
    visibleCountForGroup,
    groupContinuations,
    setGroupContinuations,
    groupContinuationsRef,
    deletedRootIds,
    groupLoadAttempts,
    groupLoadingRef,
    groupRefreshing,
    groupLoadingGenerations,
    setGroupLoadingGenerations,
    setAnnouncement,
  } = windows;
  const { childPages, activeLineage, refreshLineage } = overrides;
  const { allSessions } = merged;
  const { paginationBrowseFilter, forest, projectPaginationGroups, channelSections } = tree;
  const { loadChildPage } = branches;

  const loadedSessionsRef = useRef<readonly Session[]>([]);
  const loadedGroupWindows = useRef(
    new Map<string, { generation: number; group: SessionPaginationGroup; rows: number }>(),
  );
  const groupReadRevisions = useRef(new Map<string, string>());
  const [failedGroupRefreshes, setFailedGroupRefreshes] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  // "Only mine" keeps the list on screen, so each group must be read again. The
  // hint of one group says nothing about the others; while polling, the root
  // page read under the new filter raises the revision of every group.
  const groupReadRevision = (group: SessionPaginationGroup) =>
    listHintsAvailable
      ? `hint:${sessionListGroupRevision(dirtyScopes, group)}${mineOnly ? ":mine" : ""}`
      : `poll:${rootReadRevision}`;
  const currentGroupReadRevision = useRef(groupReadRevision);
  currentGroupReadRevision.current = groupReadRevision;
  loadedSessionsRef.current = allSessions;
  const loadMoreInGroup = useCallback(
    async (
      group: SessionPaginationGroup,
      refreshWindow = false,
      minimumAdditional = 0,
      // Automatic fill loads are layout, not a reader action: keep them quiet.
      announce = true,
      // Read past folded automation runs until the promised rows appear. Fill
      // counts sessions instead, so layout alone never starts a deep scan.
      deepScan = announce,
    ) => {
      const requestGeneration = pageGeneration;
      const current = activeSessionContinuation(
        groupContinuationsRef.current.get(group.key) ?? emptySessionContinuation(requestGeneration),
        requestGeneration,
      );
      if (current.nextCursor === null && !refreshWindow) return;
      // A quiet reconciliation must not consume an explicit pagination retry
      // or race an explicit read. Leave its revision unread instead: the
      // revision effect rereads this window once the explicit read settles.
      if (
        refreshWindow &&
        (current.failed ||
          (groupLoadingRef.current.get(group.key) === requestGeneration &&
            !groupRefreshing.current.has(group.key)))
      ) {
        groupReadRevisions.current.delete(group.key);
        return;
      }
      if (
        groupLoadingRef.current.get(group.key) === requestGeneration &&
        (refreshWindow || !groupRefreshing.current.has(group.key))
      )
        return;

      const requestedAt = new Date();
      const groupQuery = sessionPaginationGroupQuery(group, paginationBrowseFilter, requestedAt);
      if (!groupQuery) return;
      const { archivedOnly: _archivedOnly, ...groupFilters } = groupQuery;

      const attempt = (groupLoadAttempts.current.get(group.key) ?? 0) + 1;
      groupLoadAttempts.current.set(group.key, attempt);
      groupLoadingRef.current = new Map(groupLoadingRef.current).set(group.key, requestGeneration);
      if (refreshWindow) groupRefreshing.current.add(group.key);
      else {
        // Taking over a quiet reread drops its result, so leave its revision
        // unread: the revision effect rereads once this load settles.
        if (groupRefreshing.current.delete(group.key)) groupReadRevisions.current.delete(group.key);
        setGroupLoadingGenerations(
          new Map(
            [...groupLoadingRef.current].filter(([key]) => !groupRefreshing.current.has(key)),
          ),
        );
      }

      const requestIsCurrent = (): boolean =>
        paginationIdentity.current.generation === requestGeneration &&
        groupLoadAttempts.current.get(group.key) === attempt;

      // The first read already observes this revision. Do not immediately
      // reread its window on settlement; a newer hint during the read still
      // differs and is reconciled by the effect below.
      if (
        !refreshWindow &&
        loadedGroupWindows.current.get(group.key)?.generation !== requestGeneration
      )
        groupReadRevisions.current.set(group.key, currentGroupReadRevision.current(group));

      const pageSize = group.kind === "channel" ? SESSION_GROUP_VISIBLE_STEP : 50;
      // A request for more rows than one step (automatic fill) reads them in
      // one bounded page instead of a chain of four-row requests.
      const continuationLimit = Math.min(50, Math.max(pageSize, minimumAdditional));
      const listPage = async (pageCursor?: string, limit = pageSize) => {
        const readGeneration = context.sessionChannelProjectionAuthority.beginRead();
        const archiveStatus =
          group.kind === "archived" ? "archived" : browseStatus === "all" ? "active" : browseStatus;
        const page = await listReader.readPage({
          // Server-filtered projects fetch only the displayed step. Client-only
          // discovery groups retain larger pages to avoid empty-match reads.
          limit,
          includePinned: false,
          ...(needsYouOnly && group.kind !== "archived" ? { needsYouOnly: true } : {}),
          ...(mineOnly ? { mineOnly: true } : {}),
          ...(pageCursor ? { cursor: pageCursor } : {}),
          ...(group.kind !== "archived" && search ? { search } : {}),
          ...(group.kind === "archived" || hierarchyMode ? { parentSessionId: null } : {}),
          ...groupQuery,
          archiveStatus,
          // As on the root page: active lists read an automation's runs as one row.
          ...(archiveStatus === "active" ? { scheduledRuns: "group" as const } : {}),
          ...(group.kind === "archived" ? {} : { sortBy: browseSortBy }),
        });
        if (page.scheduledRuns !== "group") return { page, readGeneration };
        // Each folded row keeps the filters its count was taken under, so
        // whichever read's count the rail shows also scopes its older runs.
        const filters: ScheduledRunsReadFilters = {
          ...(needsYouOnly && group.kind !== "archived" ? { needsYouOnly: true } : {}),
          ...(mineOnly ? { mineOnly: true } : {}),
          ...(group.kind !== "archived" && search ? { search } : {}),
          ...groupFilters,
        };
        return {
          page: {
            ...page,
            sessions: page.sessions.map((session) =>
              withScheduledRunsReadFilters(session, filters),
            ),
          },
          readGeneration,
        };
      };
      const filterPage = (page: SessionListResponse): SessionListResponse => ({
        ...page,
        pinned: [],
        sessions: page.sessions.filter(
          (session) =>
            !deletedRootIds.current.has(session.rootSessionId ?? session.id) &&
            sessionMatchesPaginationGroup(session, group, requestedAt),
        ),
      });
      setGroupContinuations((states) => {
        const latest = activeSessionContinuation(
          states.get(group.key) ?? emptySessionContinuation(requestGeneration),
          requestGeneration,
        );
        return new Map(states).set(group.key, { ...latest, failed: false });
      });

      try {
        if (refreshWindow) {
          const window = loadedGroupWindows.current.get(group.key);
          if (!window || window.generation !== requestGeneration) return;
          let replacement = emptySessionContinuation(requestGeneration);
          let pagesRead = 0;
          let rowsRead = 0;
          // Revalidate only the window the user already loaded. Keep the old
          // window visible until its replacement is complete, including when
          // another device moves an old row into an exhausted group.
          do {
            // Refresh the retained window in bounded full pages, rather than
            // repeating one network request per four-row disclosure click.
            const readLimit = Math.min(500, Math.max(pageSize, window.rows - rowsRead));
            const read = await listPage(replacement.nextCursor ?? undefined, readLimit);
            if (!requestIsCurrent()) return;
            replacement = mergeSessionContinuation(
              replacement,
              requestGeneration,
              requestGeneration,
              filterPage(read.page),
              attempt,
              pagesRead === 0 ? read.readGeneration : replacement.snapshotGeneration,
              "group",
              read.readGeneration,
            );
            pagesRead += 1;
            rowsRead += readLimit;
          } while (replacement.nextCursor && rowsRead < window.rows);
          setGroupContinuations((states) => {
            // An explicit load may start before React applies this; it queues
            // its rows later, so only a changed list may drop the reread.
            if (paginationIdentity.current.generation !== requestGeneration) return states;
            return new Map(states).set(group.key, {
              ...replacement,
              sessions: replacement.sessions.filter(
                (session) => !deletedRootIds.current.has(session.rootSessionId ?? session.id),
              ),
            });
          });
          loadedGroupWindows.current.set(group.key, {
            ...window,
            rows: Math.max(pageSize, rowsRead),
          });
          setFailedGroupRefreshes((failed) => {
            const next = new Map(failed);
            next.delete(group.key);
            return next;
          });
          return;
        }
        let pageRead;
        let rebased = false;
        try {
          pageRead = await listPage(current.nextCursor ?? undefined, continuationLimit);
        } catch (cursorError) {
          if (!current.nextCursor || !(cursorError instanceof OpenGeniSessionListCursorError)) {
            throw cursorError;
          }
          pageRead = await listPage(undefined, continuationLimit);
          rebased = true;
        }
        if (!requestIsCurrent()) return;
        const reads = [pageRead];
        const received = new Map(
          filterPage(pageRead.page).sessions.map((session) => [session.id, session]),
        );
        // A disclosure counts rows, not sessions: runs of one automation fold
        // into a single row, so a page of new runs can add nothing visible.
        const loadedIds = new Set(loadedSessionsRef.current.map((session) => session.id));
        const countNewRows = sessionGroupRowCounter(loadedSessionsRef.current);
        const newlyLoadedCount = () =>
          deepScan
            ? countNewRows(received.values())
            : [...received.keys()].filter((id) => !loadedIds.has(id)).length;
        let scanned = pageRead.page.sessions.length;
        let continuationFailed = false;
        // A server that folds runs pages by rows; one older than that lists
        // every run, so a page of runs can add no row and is read in larger pages.
        const unfoldedRuns = pageRead.page.scheduledRuns !== "group";
        // Client-only groups (running/creator discovery), overlapping
        // discovery pages and an automation already shown in another group can
        // add no new row. One disclosure action continues until its display
        // step is filled, the cursor ends or the scan bound is reached.
        while (
          reads.at(-1)!.page.nextCursor &&
          newlyLoadedCount() < minimumAdditional &&
          scanned < SESSION_GROUP_DISCLOSURE_SCAN_LIMIT
        ) {
          let read;
          try {
            read = await listPage(
              reads.at(-1)!.page.nextCursor!,
              deepScan && unfoldedRuns
                ? Math.max(continuationLimit, SESSION_GROUP_FOLDED_PAGE_SIZE)
                : continuationLimit,
            );
          } catch {
            if (!requestIsCurrent()) return;
            // Keep the pages already read; Retry continues after them.
            continuationFailed = true;
            break;
          }
          if (!requestIsCurrent()) return;
          reads.push(read);
          scanned += read.page.sessions.length;
          for (const session of filterPage(read.page).sessions) received.set(session.id, session);
        }
        const page = filterPage(reads.at(-1)!.page);
        const pageReadGeneration = pageRead.readGeneration;
        const snapshotRevision =
          current.nextCursor === undefined || rebased ? attempt : current.snapshotRevision;
        const snapshotGeneration =
          current.nextCursor === undefined || rebased
            ? pageReadGeneration
            : current.snapshotGeneration;
        const newlyLoaded = newlyLoadedCount();
        const receivedRowCount = reads.reduce(
          (count, read) => count + read.page.sessions.length,
          0,
        );
        const previousWindow = loadedGroupWindows.current.get(group.key);
        loadedGroupWindows.current.set(group.key, {
          generation: requestGeneration,
          group,
          rows: sessionGroupWindowRows(
            !rebased && previousWindow?.generation === requestGeneration
              ? previousWindow.rows
              : undefined,
            receivedRowCount,
            pageSize,
            current.nextCursor !== undefined,
          ),
        });
        setGroupContinuations((states) => {
          // This request was current when it queued these rows. A quiet reread
          // may start before React applies them; it queues its own rows later,
          // so only a changed list may drop the ones already received.
          if (paginationIdentity.current.generation !== requestGeneration) return states;
          // A first page replaces what was there, also when it was read twice.
          let next =
            current.nextCursor === undefined
              ? emptySessionContinuation(requestGeneration)
              : activeSessionContinuation(
                  states.get(group.key) ?? emptySessionContinuation(requestGeneration),
                  requestGeneration,
                );
          for (const [index, read] of reads.entries()) {
            next =
              rebased && index === 0
                ? rebaseSessionContinuation(
                    next,
                    requestGeneration,
                    requestGeneration,
                    filterPage(read.page),
                    snapshotRevision,
                    snapshotGeneration,
                    "group",
                  )
                : mergeSessionContinuation(
                    next,
                    requestGeneration,
                    requestGeneration,
                    filterPage(read.page),
                    snapshotRevision,
                    snapshotGeneration,
                    "group",
                    read.readGeneration,
                  );
          }
          return new Map(states).set(group.key, {
            ...next,
            ...(continuationFailed ? { failed: true } : {}),
            sessions: next.sessions.filter(
              (session) => !deletedRootIds.current.has(session.rootSessionId ?? session.id),
            ),
          });
        });
        if (continuationFailed) {
          if (announce)
            setAnnouncement(`Older sessions in ${group.label} did not load. Retry is available.`);
          return { exhausted: false, added: newlyLoaded, failed: true };
        }
        if (announce)
          setAnnouncement(
            newlyLoaded > 0
              ? `More sessions are available in ${group.label}.`
              : page.nextCursor
                ? `No additional older sessions in ${group.label} yet.`
                : `No more older sessions in ${group.label}.`,
          );
        return { exhausted: page.nextCursor === null, added: newlyLoaded, failed: false };
      } catch {
        if (!requestIsCurrent()) return;
        if (refreshWindow) {
          // Keep the accepted rows and disclosure cursor usable. A failed
          // background refresh is not a failed request for older rows.
          setFailedGroupRefreshes((failed) => new Map(failed).set(group.key, requestGeneration));
          return;
        }
        setGroupContinuations((states) => {
          if (!requestIsCurrent()) return states;
          const latest = activeSessionContinuation(
            states.get(group.key) ?? emptySessionContinuation(requestGeneration),
            requestGeneration,
          );
          return new Map(states).set(group.key, { ...latest, failed: true });
        });
        if (announce && !refreshWindow)
          setAnnouncement(`Older sessions in ${group.label} did not load. Retry is available.`);
        return { exhausted: false, added: 0, failed: true };
      } finally {
        if (requestIsCurrent()) {
          const nextLoading = new Map(groupLoadingRef.current);
          nextLoading.delete(group.key);
          groupLoadingRef.current = nextLoading;
          groupRefreshing.current.delete(group.key);
          // A dirty hint may have arrived while this quiet refresh was busy.
          // Publish settlement even without a spinner so it cannot be lost.
          setGroupLoadingGenerations(
            new Map([...nextLoading].filter(([key]) => !groupRefreshing.current.has(key))),
          );
        }
      }
    },
    [
      listReader,
      context.sessionChannelProjectionAuthority,
      hierarchyMode,
      pageGeneration,
      paginationBrowseFilter,
      needsYouOnly,
      mineOnly,
      search,
      browseSortBy,
      browseStatus,
      groupContinuationsRef,
      groupLoadingRef,
      groupRefreshing,
      groupLoadAttempts,
      setGroupLoadingGenerations,
      paginationIdentity,
      deletedRootIds,
      setGroupContinuations,
      setAnnouncement,
    ],
  );

  useEffect(() => {
    if (!channelMode || search || browseStatus === "archived") return;
    for (const group of projectPaginationGroups) {
      const continuation = activeSessionContinuation(
        groupContinuationsRef.current.get(group.key) ?? emptySessionContinuation(pageGeneration),
        pageGeneration,
      );
      if (continuation.nextCursor === undefined && !continuation.failed) {
        void loadMoreInGroup(group);
      }
    }
  }, [
    browseStatus,
    channelMode,
    loadMoreInGroup,
    pageGeneration,
    projectPaginationGroups,
    search,
    groupContinuationsRef,
  ]);

  // A workspace-wide discovery page may contain only one row for a creator.
  // Hydrate each discovered creator independently before offering disclosure.
  useEffect(() => {
    if (browseGroupBy !== "creator" || search || browseStatus === "archived") return;
    for (const bucket of forest.grouped) {
      const creator = bucket.sessions[0]?.session.createdBy;
      if (!creator) continue;
      const group: SessionPaginationGroup = {
        key: bucket.group,
        label: bucket.label,
        kind: "creator",
        creator: creatorPageIdentity(creator),
      };
      const continuation = activeSessionContinuation(
        groupContinuationsRef.current.get(group.key) ?? emptySessionContinuation(pageGeneration),
        pageGeneration,
      );
      if (continuation.nextCursor === undefined && !continuation.failed)
        void loadMoreInGroup(group);
    }
  }, [
    browseGroupBy,
    browseStatus,
    forest.grouped,
    loadMoreInGroup,
    pageGeneration,
    search,
    groupContinuationsRef,
  ]);

  useEffect(() => {
    if (browseStatus === "active" || search) return;
    const continuation = activeSessionContinuation(
      groupContinuationsRef.current.get("archived") ?? emptySessionContinuation(pageGeneration),
      pageGeneration,
    );
    if (continuation.nextCursor === undefined && !continuation.failed) {
      void loadMoreInGroup(ARCHIVED_SESSION_GROUP);
    }
  }, [browseStatus, loadMoreInGroup, pageGeneration, search, groupContinuationsRef]);

  const refreshGroupWindow = useRef(loadMoreInGroup);
  refreshGroupWindow.current = loadMoreInGroup;
  useEffect(() => {
    for (const [key, window] of loadedGroupWindows.current) {
      if (window.generation !== pageGeneration) {
        loadedGroupWindows.current.delete(key);
        groupReadRevisions.current.delete(key);
      }
    }
  }, [pageGeneration]);
  useEffect(() => {
    for (const window of loadedGroupWindows.current.values()) {
      if (window.generation !== pageGeneration) continue;
      const revision = currentGroupReadRevision.current(window.group);
      if (groupReadRevisions.current.get(window.group.key) === revision) continue;
      // A hint arriving during a read remains dirty until that read settles.
      if (groupLoadingRef.current.get(window.group.key) === pageGeneration) continue;
      groupReadRevisions.current.set(window.group.key, revision);
      void refreshGroupWindow.current(window.group, true);
    }
  }, [
    rootReadRevision,
    pageGeneration,
    listHintsAvailable,
    dirtyScopes,
    mineOnly,
    groupContinuations,
    groupLoadingGenerations,
    groupLoadingRef,
  ]);

  // Successful scopes stay idle. A failed read remains dirty and retries on
  // the existing cadence even if no further database changes occur.
  useEffect(() => {
    if (!listHintsAvailable || document.visibilityState === "hidden") return;
    const failedChildren = [...childPages].filter(([, page]) => page.failed);
    const failedGroups = [...failedGroupRefreshes].filter(
      ([, generation]) => generation === pageGeneration,
    );
    if (
      !error &&
      !globalPinsError &&
      !channelsQuery.error &&
      !activeLineage.error &&
      !failedChildren.length &&
      !failedGroups.length
    )
      return;
    const retry = window.setTimeout(() => {
      if (error) void refresh();
      if (globalPinsError) void refreshGlobalPins();
      if (channelsQuery.error) void refreshChannels();
      if (activeLineage.error) void refreshLineage();
      for (const [parentId] of failedChildren)
        void loadChildPage(parentId, undefined, { feedbackVisible: false });
      for (const [key] of failedGroups) {
        const window = loadedGroupWindows.current.get(key);
        if (window?.generation === pageGeneration)
          void refreshGroupWindow.current(window.group, true);
      }
    }, 15_000);
    return () => window.clearTimeout(retry);
  }, [
    listHintsAvailable,
    documentForeground,
    childPages,
    failedGroupRefreshes,
    error,
    globalPinsError,
    channelsQuery.error,
    activeLineage.error,
    refresh,
    refreshGlobalPins,
    refreshChannels,
    refreshLineage,
    loadChildPage,
    pageGeneration,
  ]);

  const groupPageState = (
    group: SessionPaginationGroup,
    initialNextCursor: string | null,
    independentlyPaged: boolean,
  ) => {
    const continuation = activeSessionContinuation(
      groupContinuations.get(group.key) ?? emptySessionContinuation(pageGeneration),
      pageGeneration,
    );
    return {
      continuation,
      loading: groupLoadingGenerations.get(group.key) === pageGeneration,
      hasMore:
        continuation.nextCursor === undefined
          ? independentlyPaged || initialNextCursor !== null
          : continuation.nextCursor !== null,
    };
  };

  const paginationForGroup = (
    group: SessionPaginationGroup,
    initialNextCursor: string | null,
    independentlyPaged = false,
    nodes?: SessionTreeNode[],
  ): SessionGroupPaginationProps | undefined => {
    const {
      continuation,
      loading: groupLoading,
      hasMore,
    } = groupPageState(group, initialNextCursor, independentlyPaged);
    const visibleCount = visibleCountForGroup(group.key);
    const fillCount = fillCountForGroup(group.key);
    const hiddenLocally = !search && nodes !== undefined && nodes.length > visibleCount;
    // Only a window the person opened collapses, and only when collapsing
    // hides a row: automatic fill is layout and stays.
    const expandedByPerson =
      !search &&
      nodes !== undefined &&
      baseCountForGroup(group.key) > SESSION_GROUP_VISIBLE_STEP &&
      Math.min(nodes.length, visibleCount) > SESSION_GROUP_VISIBLE_STEP + fillCount;
    if (!hasMore && !hiddenLocally && !continuation.failed && !groupLoading && !expandedByPerson)
      return undefined;
    return {
      group,
      hasMore: hasMore || hiddenLocally || continuation.failed,
      loading: groupLoading,
      failed: continuation.failed,
      isCurrent: () => paginationIdentity.current.generation === pageGeneration,
      ...(expandedByPerson
        ? {
            onShowLess: () => {
              const holds =
                fillHolds.current.generation === pageGeneration
                  ? fillHolds.current.counts
                  : new Map<string, number>();
              holds.set(group.key, fillCount);
              fillHolds.current = { generation: pageGeneration, counts: holds };
              setArchiveWindowReductions((current) => {
                const counts = new Map(current.counts);
                counts.delete(group.key);
                return { ...current, counts };
              });
              setGroupWindows((current) => {
                const counts = new Map(
                  current.generation === pageGeneration && current.memoryId === groupWindowMemoryId
                    ? current.counts
                    : restoredGroupWindows,
                );
                counts.delete(group.key);
                return { generation: pageGeneration, memoryId: groupWindowMemoryId, counts };
              });
              setAnnouncement(`Showing fewer sessions in ${group.label}.`);
            },
          }
        : {}),
      ...(nodes && !search
        ? {
            revealCount:
              hasMore || continuation.failed
                ? SESSION_GROUP_VISIBLE_STEP
                : Math.min(SESSION_GROUP_VISIBLE_STEP, nodes.length - visibleCount),
          }
        : {}),
      onLoadMore: async (requestedGroup) => {
        if (!nodes || search)
          return (await loadMoreInGroup(requestedGroup, false, SESSION_GROUP_VISIBLE_STEP))
            ?.exhausted;
        const { nextCount, needsPage } = sessionGroupDisclosurePlan(
          visibleCount,
          nodes.length,
          hasMore,
          continuation.failed,
        );
        const result = needsPage
          ? await loadMoreInGroup(requestedGroup, false, Math.max(0, nextCount - nodes.length))
          : { exhausted: !hasMore, added: 0, failed: false };
        if (result === undefined || paginationIdentity.current.generation !== pageGeneration)
          return;
        // A current failure keeps its Retry control, but never advances the
        // disclosure window. Stale/no-op loads still return no focus outcome.
        if (result.failed) return false;
        if (fillHolds.current.generation === pageGeneration)
          fillHolds.current.counts.delete(group.key);
        setArchiveWindowReductions((current) => {
          const counts = new Map(current.counts);
          counts.delete(group.key);
          return { ...current, counts };
        });
        // Manual disclosure stacks on the automatic fill shown when clicked.
        setGroupWindows((current) => ({
          generation: pageGeneration,
          memoryId: groupWindowMemoryId,
          counts: new Map(
            current.generation === pageGeneration && current.memoryId === groupWindowMemoryId
              ? current.counts
              : restoredGroupWindows,
          ).set(group.key, Math.max(SESSION_GROUP_VISIBLE_STEP, nextCount - fillCount)),
        }));
        setAnnouncement(`Showing up to ${nextCount} sessions in ${group.label}.`);
        return result.exhausted && nodes.length + result.added <= nextCount;
      },
    };
  };

  const paginationGroupForBucket = (
    bucket: SessionForest["grouped"][number],
  ): SessionPaginationGroup | null => {
    if (browseGroupBy === "none") return { key: "workspace", label: "sessions", kind: "results" };
    if (browseGroupBy === "activity") {
      return {
        key: `activity:${bucket.group}`,
        label: bucket.label,
        kind: "activity",
        group: bucket.group as SessionRecencyGroup,
      };
    }
    if (browseGroupBy === "created") {
      return {
        key: bucket.group,
        label: bucket.label,
        kind: "created",
        group: bucket.group.replace(/^created:/, "") as SessionRecencyGroup,
      };
    }
    const creator = bucket.sessions[0]?.session.createdBy;
    return creator
      ? {
          key: bucket.group,
          label: bucket.label,
          kind: "creator",
          creator: creatorPageIdentity(creator),
        }
      : null;
  };
  const matchingResultsPagination = paginationForGroup(
    { key: "matching-results", label: "matching sessions", kind: "results" },
    nextCursor,
  );
  // Default is also a move destination: keep its header when its last row
  // leaves, even if there is no next page of unfiled sessions.
  const renderedChannelSections =
    browseStatus === "archived" ||
    !showEmptyGroups ||
    channelSections.some((section) => section.channelId === null)
      ? channelSections
      : [...channelSections, { key: "default", channelId: null, name: "Default", sessions: [] }];

  return {
    loadMoreInGroup,
    groupPageState,
    paginationForGroup,
    paginationGroupForBucket,
    matchingResultsPagination,
    renderedChannelSections,
  };
}

export type GroupPagination = ReturnType<typeof useGroupPagination>;

/** Loading enough rows to fill the visible list. */
export function useViewportFill({
  browsing,
  pages,
  windows,
  overrides,
  tree,
  projectActions,
  pagination,
  rail,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  tree: RailTree;
  projectActions: RailProjectActions;
  pagination: GroupPagination;
  rail: RailContextValue;
  activeSessionId: string | null;
}) {
  const { search, browseGroupBy, showEmptyGroups, browseStatus, appRowsPending, channelMode } =
    browsing;
  const { nextCursor, refreshSessionPages } = pages;
  const {
    pageGeneration,
    setGroupFill,
    fillCountForGroup,
    archiveFillFreeze,
    fillHolds,
    archiveReduction,
    baseCountForGroup,
    visibleCountForGroup,
    archiveExpanded,
  } = windows;
  const { fillTargetsRef, listRef, appsListRef } = overrides;
  const { paginationBrowseFilter, archivedNodes, forest, appsSectionNodes } = tree;
  const { collapsedChannelSections } = projectActions;
  const {
    loadMoreInGroup,
    groupPageState,
    paginationForGroup,
    paginationGroupForBucket,
    renderedChannelSections,
  } = pagination;

  const renderedGroupedBuckets =
    browseGroupBy === "creator" || browseGroupBy === "none" || browseGroupBy === "project"
      ? forest.grouped
      : SESSION_GROUP_ORDER.flatMap((group) => {
          const key = browseGroupBy === "created" ? `created:${group}` : group;
          const existing = forest.grouped.find((bucket) => bucket.group === key);
          if (existing) return [existing];
          const bucket: SessionForest["grouped"][number] = {
            group: key,
            label:
              browseGroupBy === "created"
                ? group === "today"
                  ? "Created today"
                  : group === "yesterday"
                    ? "Created yesterday"
                    : group === "previous7"
                      ? "Created in previous 7 days"
                      : "Created earlier"
                : SESSION_GROUP_LABELS(t)[group],
            sessions: [],
          };
          return showEmptyGroups ? [bucket] : [];
        });
  // Ungrouped, the list has no visible heading to right-click, so the Session
  // view menu offers its Show less instead.
  const ungroupedBucket = browseGroupBy === "none" ? renderedGroupedBuckets[0] : undefined;
  const ungroupedPaginationGroup = ungroupedBucket
    ? paginationGroupForBucket(ungroupedBucket)
    : null;
  const ungroupedPagination =
    ungroupedBucket && ungroupedPaginationGroup
      ? paginationForGroup(ungroupedPaginationGroup, nextCursor, false, ungroupedBucket.sessions)
      : undefined;
  const ungroupedShowLess =
    ungroupedBucket && ungroupedPagination?.onShowLess && !ungroupedPagination.loading
      ? () => {
          ungroupedPagination.onShowLess?.();
          revealSessionGroupControl(sessionGroupSectionId(ungroupedBucket.label));
        }
      : undefined;

  // Expanded, windowed groups in rendered (top-down) order. Spare rail height
  // fills these before any "Show more" control is needed.
  const fillTargets: RailFillTarget[] = [];
  const addFillTarget = (
    key: string,
    nodes: readonly SessionTreeNode[],
    group: SessionPaginationGroup | null,
    initialNextCursor: string | null,
    independentlyPaged: boolean,
  ) => {
    const state = group ? groupPageState(group, initialNextCursor, independentlyPaged) : null;
    fillTargets.push({
      key,
      group,
      loaded: nodes.length,
      base: Math.max(0, baseCountForGroup(key) - archiveReduction(key)),
      visibleSessionIds: sessionGroupWindowNodes(
        nodes,
        visibleCountForGroup(key),
        activeSessionId,
        0,
      ).map((node) => node.session.id),
      // Failed pages keep their Retry control. Active sessions are filtered
      // client-side across the whole workspace, so fill uses only loaded rows.
      hasMore:
        state !== null &&
        state.hasMore &&
        !state.continuation.failed &&
        !(group?.kind === "activity" && group.group === "active"),
      loading: state?.loading ?? false,
    });
  };
  if (!search) {
    if (browseStatus !== "archived" && channelMode) {
      for (const section of renderedChannelSections) {
        if (collapsedChannelSections.has(section.key)) continue;
        const group = sessionPaginationProjectGroup(section.channelId, section.name);
        addFillTarget(group.key, section.sessions, group, null, true);
      }
    } else if (browseStatus !== "archived") {
      if (browseGroupBy !== "none" && forest.running.length > 0) {
        addFillTarget(
          "activity:active",
          forest.running,
          { key: "activity:active", label: "Active", kind: "activity", group: "active" },
          nextCursor,
          false,
        );
      }
      for (const bucket of renderedGroupedBuckets) {
        const group = paginationGroupForBucket(bucket);
        addFillTarget(
          group?.key ?? bucket.group,
          bucket.sessions,
          group,
          nextCursor,
          browseGroupBy === "creator",
        );
      }
    }
    if (browseStatus !== "active" && archiveExpanded) {
      addFillTarget("archived", archivedNodes, ARCHIVED_SESSION_GROUP, null, true);
    }
  }
  fillTargetsRef.current = fillTargets;
  const fillGenerationRef = useRef(pageGeneration);
  fillGenerationRef.current = pageGeneration;
  const lastFillViewportHeight = useRef<number | null>(null);
  const measureFill = useCallback(() => {
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>("[data-rail-scroll-viewport]");
    if (!list || !viewport) return;
    // Row pitch comes from the rendered rows, so density and coarse-pointer
    // sizing need no constants here.
    const rows = [...list.querySelectorAll<HTMLElement>("[data-session-row]")].map((row) =>
      (row.parentElement ?? row).getBoundingClientRect(),
    );
    const first = rows[0];
    if (!first || first.height <= 0) return;
    const gap = rows[1] ? rows[1].top - first.top : 0;
    const rowHeight = gap > first.height && gap < first.height * 2 ? gap : first.height;
    const viewportHeight = viewport.clientHeight;
    const frozen = archiveFillFreeze.current;
    if (frozen?.generation === fillGenerationRef.current && frozen.height === viewportHeight)
      return;
    archiveFillFreeze.current = null;
    const previousHeight = lastFillViewportHeight.current;
    lastFillViewportHeight.current = viewportHeight;
    // The Apps section follows the list, so the list fills only what it leaves.
    const apps = appsListRef.current?.closest<HTMLElement>("[data-sessions-apps-section]");
    const contentBottom =
      Math.max(list.getBoundingClientRect().bottom, apps?.getBoundingClientRect().bottom ?? 0) -
      viewport.getBoundingClientRect().top +
      viewport.scrollTop;
    const free = viewportHeight - contentBottom;
    const freeRows = free >= 0 ? Math.floor(free / rowHeight) : -Math.ceil(-free / rowHeight);
    // Only a shorter viewport takes rows back. Manual disclosure, expanded
    // branches and new sessions scroll instead of retracting visible rows.
    const shrink = previousHeight !== null && viewportHeight < previousHeight;
    const generation = fillGenerationRef.current;
    setGroupFill((current) => {
      const counts = current.generation === generation ? current.counts : new Map<string, number>();
      const holds = fillHolds.current.generation === generation ? fillHolds.current.counts : null;
      // A held group keeps its fill; the spare rows go on to the next group.
      const targets = holds?.size
        ? fillTargetsRef.current.map((target) =>
            holds.has(target.key) ? { ...target, maxFill: holds.get(target.key) } : target,
          )
        : fillTargetsRef.current;
      const next = planSessionGroupFill(targets, counts, freeRows, shrink);
      return current.generation === generation && sameSessionGroupFill(counts, next)
        ? current
        : { generation, counts: next };
    });
  }, [listRef, archiveFillFreeze, appsListRef, setGroupFill, fillHolds, fillTargetsRef]);
  useEffect(() => {
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>("[data-rail-scroll-viewport]");
    if (!list || !viewport || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureFill();
      });
    };
    // The viewport resizes with the window and rail chrome; the list resizes
    // when groups collapse, rows load or the selected row changes.
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    observer.observe(list);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [measureFill, listRef]);
  // The Apps section resizes on Show more and when an app opens.
  const appsSectionShown =
    appsSectionNodes !== null && appsSectionNodes.shown.length > 0 && !appRowsPending;
  useEffect(() => {
    const apps = appsListRef.current?.closest<HTMLElement>("[data-sessions-apps-section]");
    if (!appsSectionShown || !apps || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureFill();
      });
    });
    observer.observe(apps);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [appsSectionShown, measureFill, appsListRef]);
  const fillSignature = fillTargets
    .map(
      (target) =>
        `${target.key}:${target.loaded}:${target.base}:${target.hasMore ? 1 : 0}:${
          target.loading ? 1 : 0
        }:${fillCountForGroup(target.key)}`,
    )
    .join("|");
  // Membership or paging can change without resizing the list (for example a
  // group becoming exhausted). Re-plan on those transitions too.
  useEffect(() => {
    const frame = requestAnimationFrame(measureFill);
    return () => cancelAnimationFrame(frame);
  }, [fillSignature, measureFill, pageGeneration]);
  // Load rows that the fill plan shows but no page holds yet. Each request is
  // keyed by what it asks for, so a page with no new rows is not retried.
  const fillRequests = useRef(new Map<string, string>());
  useEffect(() => {
    for (const target of fillTargetsRef.current) {
      const fill = fillCountForGroup(target.key);
      const visible = target.base + fill;
      // Restored manual windows load too, after the rail returns from Settings.
      const restored = target.base > SESSION_GROUP_VISIBLE_STEP;
      if (!target.group || !target.hasMore || target.loading || (fill === 0 && !restored)) continue;
      if (visible <= target.loaded) continue;
      const request = `${pageGeneration}:${target.loaded}:${visible}`;
      if (fillRequests.current.get(target.key) === request) continue;
      fillRequests.current.set(target.key, request);
      // A restored window is one the person opened: until its rows are back
      // it reads past folded runs. Later layout-only growth stays shallow.
      const deepScan = restored && target.loaded < target.base;
      void loadMoreInGroup(target.group, false, visible - target.loaded, false, deepScan);
    }
  }, [fillCountForGroup, fillSignature, loadMoreInGroup, pageGeneration, fillTargetsRef]);

  // The discovery cursor is workspace-wide, so it cannot prove that any
  // individual project contains older rows. Keep its control outside projects.
  const workspacePagination = paginationForGroup(
    { key: "workspace", label: "this workspace", kind: "results" },
    nextCursor,
  );
  const activePagination = paginationForGroup(
    { key: "activity:active", label: "Active", kind: "activity", group: "active" },
    nextCursor,
  );
  const creatorDiscoveryPagination =
    browseGroupBy === "creator" && !paginationBrowseFilter.creator
      ? paginationForGroup(
          {
            key: "creator-discovery",
            label: "More creators",
            kind: "creatorDiscovery",
            knownCreators: forest.grouped.flatMap((bucket) => {
              const creator = bucket.sessions[0]?.session.createdBy;
              return creator ? [creatorPageIdentity(creator)] : [];
            }),
          },
          nextCursor,
        )
      : undefined;

  // Cross-tab invalidation and lifecycle reconciliation. Cross-device commit
  // hints arrive within the existing 15s cadence; focus/online reconcile now.
  useEffect(
    () => subscribeToSessionPinChanges(rail.workspaceId, () => void refreshSessionPages()),
    [rail.workspaceId, refreshSessionPages],
  );
  useEffect(() => {
    const reconcile = () => void refreshSessionPages();
    const onVisibility = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    window.addEventListener("focus", reconcile);
    window.addEventListener("online", reconcile);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", reconcile);
      window.removeEventListener("online", reconcile);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshSessionPages]);

  return {
    renderedGroupedBuckets,
    ungroupedBucket,
    ungroupedPagination,
    ungroupedShowLess,
    appsSectionShown,
    workspacePagination,
    activePagination,
    creatorDiscoveryPagination,
  };
}

export type ViewportFill = ReturnType<typeof useViewportFill>;
