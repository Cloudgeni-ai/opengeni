import { type ChatClient, type ChatSession, OpenGeniApiError } from "@opengeni/sdk";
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
import type { AppContextValue } from "../../../app-context";
import { creatorNeedsLabel, useCreatorLabelResolver } from "../../../lib/creator-labels";
import { countNeedsYou, filterNeedsYou } from "../../../lib/needs-you";
import {
  latestSessionAttentionProjection,
  subscribeToSessionAttentionChanges,
} from "../../../lib/session-attention";
import { sessionBrowsePreferencesCustomized } from "../../../lib/session-browse-preferences";
import {
  discardRejectedSessionChannelMove,
  readSessionChannelMovePoint,
  reconcileSessionChannelMovePointRead,
  reconcileSessionChannelMoves,
} from "../../../lib/session-channel-move";
import {
  type SessionPaginationBrowseFilter,
  sessionPaginationProjectGroup,
} from "../../../lib/session-group-pagination";
import type { RailSession, RailSession as Session } from "../../../lib/session-list-entry";
import {
  activeSessionContinuation,
  compareSessionArchiveOrder,
  emptySessionContinuation,
} from "../../../lib/session-pagination";
import {
  applySessionChannelProjection,
  applySessionPinProjection,
} from "../../../lib/session-pins";
import { sessionSiteOrigin } from "../../../lib/session-site-origin";
import {
  buildPinnedRailSections,
  channelRailSections,
  compareSessionBrowse,
  groupSessionForestForBrowse,
  projectRailSessions,
  railSectionsFor,
  sessionCreatorLabelMap,
  sessionProjectTotals,
  siteRowKey,
  sortSessionForest,
  withoutSidebarApps,
} from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { RailBrowsing } from "./browsing";
import { APPS_SECTION_ROWS, appNeedsYou } from "./empty-states";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import { type RailPages, findSessionTreeNode } from "./pages";
import type { RailSessions } from "./sessions";

/** Chats arranged into pinned rows, apps, projects and date groups. */
export function useRailTree({
  browsing,
  pages,
  windows,
  overrides,
  merged,
  rail,
  context,
  knownListSessions,
  sessionClient,
  setContextSession,
  activeSessionId,
  activeSiteId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  merged: RailSessions;
  rail: RailContextValue;
  context: AppContextValue;
  knownListSessions: RefObject<ReadonlyMap<string, RailSession>>;
  sessionClient: ChatClient;
  setContextSession: Dispatch<SetStateAction<ChatSession | null>>;
  activeSessionId: string | null;
  activeSiteId: string | null;
}) {
  const {
    browsePreferences,
    browseGroupBy,
    browseSortBy,
    showEmptyGroups,
    needsYouOnly,
    browseStatus,
    hierarchyMode,
    appRows,
    appsSection,
    sidebarApps,
    channelMode,
  } = browsing;
  const {
    archivedSiteIds,
    rootPage,
    globalPinPage,
    channels,
    sessions,
    globalPinned,
    globalPinsLoading,
    globalPinsError,
  } = pages;
  const {
    pageGeneration,
    visibleNodesForGroup,
    groupContinuations,
    activeGroupContinuations,
    groupLoadingGenerations,
  } = windows;
  const {
    setChildPages,
    childLoadEpoch,
    sitePinOverrides,
    siteMoveOverrides,
    channelMoveOverrides,
    setChannelMoveOverrides,
    archiveTransitions,
    setAttentionOverrides,
    pendingSessionFocus,
    channelMoveProbes,
    loadedChildren,
  } = overrides;
  const { channelAuthoritySessions, serverSessions, allSessions } = merged;

  // A spawned row archives its workstream, so its row reads the root's state.
  const workstreamRoots = useMemo(
    () =>
      new Map(
        allSessions
          .filter((session) => session.parentSessionId === null)
          .map((session) => [session.id, session]),
      ),
    [allSessions],
  );
  const workstreamRootsRef = useRef(workstreamRoots);
  workstreamRootsRef.current = workstreamRoots;

  const verifySessionChannelMove = useCallback(
    (sessionId: string, operation: number): Promise<void> => {
      const existing = channelMoveProbes.current.get(sessionId);
      if (existing?.operation === operation) return existing.promise;

      let readGeneration = 0;
      const detailReadOwner = {};
      const promise = readSessionChannelMovePoint(
        sessionClient,
        rail.workspaceId,
        sessionId,
        () => {
          readGeneration = context.sessionChannelProjectionAuthority.beginDetailRead(
            detailReadOwner,
            { id: sessionId, workspaceId: rail.workspaceId },
          );
        },
      )
        .then((authoritative) => {
          const currentProbe = channelMoveProbes.current.get(sessionId);
          if (currentProbe?.operation !== operation) return;
          const accepted = context.sessionChannelProjectionAuthority.recordRead(
            authoritative,
            readGeneration,
          );
          if (accepted) {
            setChannelMoveOverrides((current) =>
              reconcileSessionChannelMovePointRead(current, sessionId, operation, authoritative),
            );
            setContextSession((current) => applySessionChannelProjection(current, authoritative));
            return;
          }

          // A still-newer accepted detail/point read won while this request was
          // in flight. Retire only this operation's overlay, then expose that
          // persistent winner instead of the rejected response.
          setChannelMoveOverrides((current) =>
            discardRejectedSessionChannelMove(current, sessionId, operation),
          );
          const winner = context.sessionChannelProjectionAuthority.project(
            authoritative,
            readGeneration,
          );
          if (context.sessionChannelProjectionAuthority.owns(winner)) {
            setContextSession((current) => applySessionChannelProjection(current, winner));
          }
        })
        .catch((requestError: unknown) => {
          const currentProbe = channelMoveProbes.current.get(sessionId);
          if (
            currentProbe?.operation !== operation ||
            !(requestError instanceof OpenGeniApiError) ||
            requestError.status !== 404
          ) {
            return;
          }
          // Whether this absence is accepted or loses to a still-newer read,
          // exact post-settlement evidence makes the temporary move overlay
          // redundant. Persistent authority retains any newer present winner.
          context.sessionChannelProjectionAuthority.recordMissing(
            { id: sessionId, workspaceId: rail.workspaceId },
            readGeneration,
          );
          setChannelMoveOverrides((current) =>
            reconcileSessionChannelMovePointRead(current, sessionId, operation, null),
          );
        });
      const probe = { operation, promise };
      channelMoveProbes.current.set(sessionId, probe);
      void promise.finally(() => {
        context.sessionChannelProjectionAuthority.finishDetailReads(detailReadOwner);
        if (channelMoveProbes.current.get(sessionId) === probe) {
          channelMoveProbes.current.delete(sessionId);
        }
      });
      return promise;
    },
    [
      context.sessionChannelProjectionAuthority,
      rail.workspaceId,
      sessionClient,
      setContextSession,
      channelMoveProbes,
      setChannelMoveOverrides,
    ],
  );

  // Matching causally authoritative list/page evidence confirms the optimistic
  // destination. Display-only retained rows cannot confirm or disagree: their
  // channel may have been patched from context after their list authority
  // expired. Resolve absent or different authority with an exact point read
  // started after the write. That point read can preserve the optimistic move,
  // supersede it with a newer cross-client move, or retire it after deletion
  // without requiring a database schema revision.
  useEffect(() => {
    setChannelMoveOverrides((current) =>
      reconcileSessionChannelMoves(current, channelAuthoritySessions),
    );
    const authoritativeById = new Map(
      channelAuthoritySessions.map((session) => [session.id, session]),
    );
    for (const [sessionId, override] of channelMoveOverrides) {
      if (!override.committed) continue;
      const authoritativeEvidence = authoritativeById.get(sessionId);
      if (
        authoritativeEvidence &&
        (authoritativeEvidence.channelId ?? null) === override.channelId
      ) {
        continue;
      }
      void verifySessionChannelMove(sessionId, override.operation);
    }
  }, [
    channelMoveOverrides,
    channelAuthoritySessions,
    verifySessionChannelMove,
    setChannelMoveOverrides,
  ]);

  useEffect(() => {
    channelMoveProbes.current.clear();
    pendingSessionFocus.current = null;
    setChannelMoveOverrides(new Map());
  }, [rail.workspaceId, channelMoveProbes, pendingSessionFocus, setChannelMoveOverrides]);
  const branchParentsById = useRef<ReadonlyMap<string, Session>>(new Map());
  branchParentsById.current = new Map(allSessions.map((session) => [session.id, session]));
  knownListSessions.current = branchParentsById.current;

  useEffect(() => {
    setAttentionOverrides(new Map());
    return subscribeToSessionAttentionChanges((projection) => {
      setAttentionOverrides((current) => {
        const latest = latestSessionAttentionProjection(current.get(projection.id), projection);
        if (latest !== projection) return current;
        const next = new Map(current);
        next.set(projection.id, latest);
        if (next.size > 64) next.delete(next.keys().next().value!);
        return next;
      });
    });
  }, [rail.workspaceId, setAttentionOverrides]);
  const creatorSessions = useMemo(() => {
    if (!hierarchyMode) return allSessions;
    const loadedIds = new Set(allSessions.map((session) => session.id));
    return allSessions.filter(
      (session) => !session.parentSessionId || !loadedIds.has(session.parentSessionId),
    );
  }, [allSessions, hierarchyMode]);
  // Name people frozen without a label, so creator groups never show an id.
  const resolveCreator = useCreatorLabelResolver(
    rail.workspaceId,
    browseGroupBy === "creator" &&
      creatorSessions.some((session) => creatorNeedsLabel(session.createdBy)),
  );
  const creatorLabels = useMemo(
    () =>
      sessionCreatorLabelMap(
        creatorSessions.map((session) =>
          creatorNeedsLabel(session.createdBy)
            ? {
                ...session,
                createdBy: { ...session.createdBy, ...resolveCreator(session.createdBy) },
              }
            : session,
        ),
      ),
    [creatorSessions, resolveCreator],
  );
  const paginationBrowseFilter = useMemo<SessionPaginationBrowseFilter>(
    () => ({
      creator: null,
      dateField: "activity",
      dateRange: "any",
    }),
    [],
  );
  const browseControlsActive = sessionBrowsePreferencesCustomized(browsePreferences);
  const needsYouCount =
    (hierarchyMode && browseStatus !== "archived" ? rootPage.totals : globalPinPage.totals)
      ?.needsYouCount ?? countNeedsYou(allSessions);
  const projectTotals = useMemo(
    () =>
      hierarchyMode && rootPage.totals
        ? sessionProjectTotals(
            rootPage.totals,
            channels.map((channel) => channel.id),
          )
        : null,
    [channels, hierarchyMode, rootPage.totals],
  );
  const acceptedAttentionRoots = useMemo(
    () =>
      new Set(
        needsYouOnly
          ? [...sessions, ...activeGroupContinuations.flatMap(([, page]) => page.sessions)]
              .filter((session) => session.parentSessionId === null)
              .map((session) => session.id)
          : [],
      ),
    [needsYouOnly, sessions, activeGroupContinuations],
  );
  const browseSessions = useMemo(
    () =>
      (needsYouOnly
        ? hierarchyMode
          ? allSessions.filter(
              (session) =>
                acceptedAttentionRoots.has(session.rootSessionId) ||
                filterNeedsYou([session]).length > 0,
            )
          : filterNeedsYou(allSessions)
        : allSessions
      ).filter((session) => {
        if (archiveTransitions.has(session.rootSessionId)) return false;
        // Child rows inherit their root's archive membership from the
        // lineage query. Only roots carry the personal archive projection.
        return (
          session.parentSessionId !== null ||
          browseStatus === "all" ||
          Boolean(session.archived) === (browseStatus === "archived")
        );
      }),
    [
      allSessions,
      archiveTransitions,
      browseStatus,
      needsYouOnly,
      hierarchyMode,
      acceptedAttentionRoots,
    ],
  );

  // A complete pins-only page makes presence authoritative, but absence does
  // not carry the version of a remotely unpinned relation. Loaded child pages
  // can outlive many root/global polls, so point-read only their stale positive
  // pins and merge the exact revision back into every cached parent page.
  const staleChildPinProbes = useRef(new Map<string, string>());
  useEffect(() => {
    if (globalPinsLoading || globalPinsError) return;
    const pinnedIds = new Set(globalPinned.map((session) => session.id));
    const stalePins = loadedChildren.filter(
      (session) => session.pinned && !pinnedIds.has(session.id),
    );
    const staleKeys = new Set(
      stalePins.map((session) => `${session.id}:${session.pinVersion ?? 0}`),
    );
    for (const [sessionId, key] of staleChildPinProbes.current) {
      if (!staleKeys.has(key)) staleChildPinProbes.current.delete(sessionId);
    }
    const childEpoch = childLoadEpoch.current;
    for (const stale of stalePins) {
      const key = `${stale.id}:${stale.pinVersion ?? 0}`;
      if (staleChildPinProbes.current.get(stale.id) === key) continue;
      staleChildPinProbes.current.set(stale.id, key);
      void context.client
        .getSession(rail.workspaceId, stale.id)
        .then((authoritative) => {
          if (
            childLoadEpoch.current !== childEpoch ||
            staleChildPinProbes.current.get(stale.id) !== key
          ) {
            return;
          }
          setChildPages((current) => {
            let changed = false;
            const next = new Map(current);
            for (const [parentId, page] of current) {
              const projectedSessions = page.sessions.map((session) => {
                if (session.id !== stale.id) return session;
                const projected = applySessionPinProjection(session, authoritative) ?? session;
                if (projected !== session) changed = true;
                return projected;
              });
              if (projectedSessions.some((session, index) => session !== page.sessions[index])) {
                next.set(parentId, { ...page, sessions: projectedSessions });
              }
            }
            return changed ? next : current;
          });
        })
        .catch((requestError: unknown) => {
          if (requestError instanceof OpenGeniApiError && requestError.status === 404) {
            setChildPages((current) => {
              let changed = false;
              const next = new Map(current);
              for (const [parentId, page] of current) {
                const retainedSessions = page.sessions.filter((session) => session.id !== stale.id);
                if (retainedSessions.length !== page.sessions.length) {
                  changed = true;
                  next.set(parentId, { ...page, sessions: retainedSessions });
                }
              }
              return changed ? next : current;
            });
          }
          if (staleChildPinProbes.current.get(stale.id) === key) {
            staleChildPinProbes.current.delete(stale.id);
          }
        });
    }
  }, [
    context.client,
    globalPinned,
    globalPinsError,
    globalPinsLoading,
    loadedChildren,
    rail.workspaceId,
    childLoadEpoch,
    setChildPages,
  ]);
  const openSessionId = context.session?.id;
  const openSessionWorkspaceId = context.session?.workspaceId;
  const openSessionPinned = Boolean(context.session?.pinned);
  const openSessionPinVersion = context.session?.pinVersion ?? 0;
  // The route header and rail intentionally keep separate projections. Merge
  // list-owned pin and project fields into the open session while preserving
  // route/SSE-owned lifecycle and content. Project reconciliation is paused
  // only while an optimistic move owns the row; its point-read fence updates
  // the context directly and prevents a pre-write list response from winning.
  useEffect(() => {
    if (!openSessionId || openSessionWorkspaceId !== rail.workspaceId) return;
    // Do not feed the rail's short-lived optimistic override into the route
    // header. A same-version optimistic timestamp can make a later failed
    // rollback look non-exact, causing its authoritative lower revision to be
    // rejected as stale and leaving the header pinned forever.
    const projected = serverSessions.find((candidate) => candidate.id === openSessionId);
    if (!projected) return;
    setContextSession((current) => {
      const pinProjected = applySessionPinProjection(current, projected);
      return channelMoveOverrides.has(openSessionId)
        ? pinProjected
        : applySessionChannelProjection(pinProjected, projected);
    });
  }, [
    channelMoveOverrides,
    openSessionId,
    openSessionWorkspaceId,
    rail.workspaceId,
    serverSessions,
    setContextSession,
  ]);

  const activePinProbe = useRef<{ key: string | null; operation: number }>({
    key: null,
    operation: 0,
  });
  useEffect(() => {
    const globalPageContainsOpenSession = globalPinned.some(
      (candidate) => candidate.id === openSessionId,
    );
    if (
      !openSessionId ||
      openSessionWorkspaceId !== rail.workspaceId ||
      !openSessionPinned ||
      globalPinsLoading ||
      globalPinsError ||
      globalPageContainsOpenSession
    ) {
      activePinProbe.current.key = null;
      activePinProbe.current.operation += 1;
      return;
    }

    const key = `${openSessionId}:${openSessionPinVersion}`;
    if (activePinProbe.current.key === key) return;
    const operation = ++activePinProbe.current.operation;
    activePinProbe.current.key = key;
    void context.client
      .getSession(rail.workspaceId, openSessionId)
      .then((authoritative) => {
        if (activePinProbe.current.operation !== operation) return;
        // Point reads are used only for the absent pin projection. Route/SSE
        // remains authoritative for every lifecycle and content field.
        setContextSession((current) => applySessionPinProjection(current, authoritative));
      })
      .catch(() => {
        if (activePinProbe.current.operation === operation) {
          activePinProbe.current.key = null;
        }
      });
  }, [
    context.client,
    globalPinned,
    globalPinsError,
    globalPinsLoading,
    openSessionId,
    openSessionPinned,
    openSessionPinVersion,
    openSessionWorkspaceId,
    rail.workspaceId,
    setContextSession,
  ]);

  // Search results are deliberately flat because a partial match set is not a
  // tree. Normal and custom-grouped browsing carry true roots, lazily loaded
  // children, and the active lineage.
  const projectedSessions = useMemo(
    () =>
      projectRailSessions(
        browseStatus === "archived" ? [] : browseSessions.filter((session) => !session.archived),
        hierarchyMode,
      ),
    [browseSessions, browseStatus, hierarchyMode],
  );
  const archivedNodes = useMemo(() => {
    const archived = buildPinnedRailSections(
      projectRailSessions(
        browseSessions.filter((session) => browseStatus === "archived" || session.archived),
        hierarchyMode,
      ),
    ).complete;
    return [...archived.running, ...archived.grouped.flatMap((bucket) => bucket.sessions)].sort(
      (a, b) => compareSessionArchiveOrder(a.session, b.session),
    );
  }, [browseSessions, browseStatus, hierarchyMode]);
  // A Site pin or move in flight shows at once; the next read confirms it.
  const siteGroups = useMemo(
    () =>
      rootPage.siteGroups?.map((group) => {
        const moved = siteMoveOverrides.get(siteRowKey(group.siteId, group.channelId));
        const placed = moved ? { ...group, channelId: moved.channelId } : group;
        const override = sitePinOverrides.get(group.siteId);
        if (!override) return placed;
        const { pinned: _pinned, pinnedAt: _pinnedAt, ...unpinned } = placed;
        return override.pinned
          ? { ...unpinned, pinned: true as const, pinnedAt: override.pinnedAt }
          : unpinned;
      }),
    [rootPage.siteGroups, sitePinOverrides, siteMoveOverrides],
  );
  // The helper builds all three projections together so explicit nested pins
  // never disappear into an ancestor shortcut.
  const railSections = useMemo(
    () =>
      buildPinnedRailSections(projectedSessions, new Date(), {
        // Sites are stable rows whenever the rail is a hierarchy. Search is
        // flat: a matching conversation is listed as itself.
        groupSites: appRows && hierarchyMode,
        siteGroups,
        archivedSiteIds,
        // An Apps section lists each app once, whichever projects its chats are in.
        siteRowsByProject: channelMode && !appsSection,
        workspaceId: rail.workspaceId,
        creator: { kind: "subject", subjectId: context.accessContext.subjectId },
      }),
    [
      projectedSessions,
      appRows,
      hierarchyMode,
      siteGroups,
      archivedSiteIds,
      channelMode,
      appsSection,
      rail.workspaceId,
      context.accessContext.subjectId,
    ],
  );
  // With apps in a section of their own, Sessions lists everything else.
  const sessionSections = useMemo(
    () => railSectionsFor(railSections, appsSection ? "sessions" : null),
    [railSections, appsSection],
  );
  const forest = useMemo(
    () =>
      sortSessionForest(
        browseGroupBy === "activity"
          ? sessionSections.ordinary
          : groupSessionForestForBrowse(sessionSections.ordinary, browseGroupBy, { creatorLabels }),
        browseSortBy,
      ),
    [browseGroupBy, browseSortBy, creatorLabels, sessionSections.ordinary],
  );
  const visibleForest = useMemo(
    () => ({
      running: visibleNodesForGroup("activity:active", forest.running),
      grouped: forest.grouped.map((bucket) => ({
        ...bucket,
        sessions: visibleNodesForGroup(
          browseGroupBy === "none"
            ? "workspace"
            : browseGroupBy === "activity"
              ? `activity:${bucket.group}`
              : bucket.group,
          bucket.sessions,
        ),
      })),
    }),
    [browseGroupBy, forest, visibleNodesForGroup],
  );
  // Keep personal pin order while applying the selected sort to shortcut descendants.
  const pinnedNodes = useMemo(
    () =>
      sessionSections.pinned.map((node) => ({
        ...node,
        children: sortSessionForest({ running: node.children, grouped: [] }, browseSortBy).running,
      })),
    [sessionSections.pinned, browseSortBy],
  );
  // The Apps section's rows: pinned apps first, then the rest in the list's
  // sort. Needs you lists the apps with a chat that needs the person;
  // Archived lists no apps.
  const appNodes = useMemo(() => {
    if (!appsSection || browseStatus === "archived") return null;
    const apps = railSectionsFor(railSections, "apps", needsYouOnly ? appNeedsYou : null);
    const inSidebar = sidebarApps?.has;
    return {
      pinned: withoutSidebarApps(apps.pinned, inSidebar).map((node) => ({
        ...node,
        children: sortSessionForest({ running: node.children, grouped: [] }, browseSortBy).running,
      })),
      rest: sortSessionForest(
        {
          running: withoutSidebarApps(
            [
              ...apps.ordinary.running,
              ...apps.ordinary.grouped.flatMap((bucket) => bucket.sessions),
            ],
            inSidebar,
          ),
          grouped: [],
        },
        browseSortBy,
      ).running,
    };
  }, [appsSection, browseStatus, browseSortBy, needsYouOnly, railSections, sidebarApps]);
  // The Apps section shows its first rows and a Show more for the rest; an
  // open app or app chat beyond them shows too.
  // The open app: its own page, or the app one of its chats belongs to.
  const openSiteId =
    activeSiteId ??
    (activeSessionId &&
    context.session?.id === activeSessionId &&
    context.session.parentSessionId === null
      ? (sessionSiteOrigin(context.session)?.siteId ?? null)
      : null);
  const [appsShowAll, setAppsShowAll] = useState(false);
  const appsSectionNodes = useMemo(() => {
    if (!appNodes) return null;
    const all = [...appNodes.pinned, ...appNodes.rest];
    if (all.length <= APPS_SECTION_ROWS)
      return { shown: all, hidden: 0, more: false, collapsible: false };
    const shown = all.slice(0, APPS_SECTION_ROWS);
    const open = all
      .slice(APPS_SECTION_ROWS)
      .find(
        (node) =>
          (openSiteId !== null && node.siteGroup?.siteId === openSiteId) ||
          findSessionTreeNode([node], activeSessionId) !== null,
      );
    const hidden = all.length - shown.length - (open ? 1 : 0);
    // Expanded, Show less is offered only when collapsing would hide apps.
    if (appsShowAll) return { shown: all, hidden: 0, more: false, collapsible: hidden > 0 };
    return { shown: open ? [...shown, open] : shown, hidden, more: hidden > 0, collapsible: false };
  }, [appNodes, appsShowAll, activeSessionId, openSiteId]);
  // ⌘1 to ⌘9 and next/previous chat open chats; a pinned Site row is not one.
  const pinnedChatNodes = useMemo(
    () => pinnedNodes.filter((node) => !node.siteGroup),
    [pinnedNodes],
  );
  // The hierarchy rail always has the same shape: unfiled Recents first, then
  // workstreams. A workspace with no created workstreams should not fall back
  // to a completely different recency UI.
  const projectPaginationGroups = useMemo(
    () => [
      ...channels.map((channel) => sessionPaginationProjectGroup(channel.id, channel.name)),
      sessionPaginationProjectGroup(null, "Default"),
    ],
    [channels],
  );
  const channelSections = useMemo(
    () =>
      channelMode
        ? channelRailSections(forest, channels)
            .map((section) => ({
              ...section,
              sessions: [...section.sessions].sort((a, b) =>
                compareSessionBrowse(a.session, b.session, browseSortBy),
              ),
            }))
            .filter((section) => {
              if (browseStatus === "archived") return false;
              if (showEmptyGroups || section.sessions.length > 0) return true;
              const key = sessionPaginationProjectGroup(section.channelId, section.name).key;
              const continuation = activeSessionContinuation(
                groupContinuations.get(key) ?? emptySessionContinuation(pageGeneration),
                pageGeneration,
              );
              // An off-page project still needs a visible retry when its first
              // independent read fails (and a loading state while it starts).
              return continuation.failed || groupLoadingGenerations.get(key) === pageGeneration;
            })
        : [],
    [
      channelMode,
      forest,
      channels,
      browseSortBy,
      browseStatus,
      showEmptyGroups,
      groupContinuations,
      groupLoadingGenerations,
      pageGeneration,
    ],
  );

  return {
    workstreamRoots,
    workstreamRootsRef,
    verifySessionChannelMove,
    branchParentsById,
    paginationBrowseFilter,
    browseControlsActive,
    needsYouCount,
    projectTotals,
    browseSessions,
    archivedNodes,
    siteGroups,
    railSections,
    forest,
    visibleForest,
    pinnedNodes,
    openSiteId,
    setAppsShowAll,
    appsSectionNodes,
    pinnedChatNodes,
    projectPaginationGroups,
    channelSections,
  };
}

export type RailTree = ReturnType<typeof useRailTree>;
