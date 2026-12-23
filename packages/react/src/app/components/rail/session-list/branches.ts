import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppContextValue } from "../../../app-context";
import {
  beginSessionBranchRequest,
  commitSessionBranchPage,
  failSessionBranchRequest,
  readLoadedSessionBranchWindow,
  sessionBranchNeedsHydration,
  sessionBranchSummaryDecision,
  sessionBranchSummaryKey,
  upsertSessionBranchChild,
} from "../../../lib/session-branch-cache";
import type { SessionListDirtyScopes } from "../../../lib/session-list-dirty-scopes";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { defaultExpandedAncestors, sessionAncestorPath } from "../../../lib/session-rail";
import {
  SCHEDULED_RUNS_STEP,
  compareScheduledRuns,
  parseScheduledRunsBranchKey,
  parseSiteRowKey,
  scheduledRunsBranchKey,
  scheduledRunsOf,
  scheduledTaskIdOf,
  siteRowConversationCount,
} from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { RailBrowsing } from "./browsing";
import type { RailOverrides } from "./overrides";
import type { RailPages } from "./pages";
import type { RailRowActions } from "./row-actions";
import { type ScheduledRunsReadFilters, scheduledRunsReadFiltersOf } from "./row-context";
import type { RailSessions } from "./sessions";
import type { RailTree } from "./tree";

/** Which chats are open in the tree, and loading what is under them. */
export function useRailBranches({
  browsing,
  pages,
  overrides,
  merged,
  tree,
  rowActions,
  rail,
  context,
  listHintsAvailable,
  dirtyScopes,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  overrides: RailOverrides;
  merged: RailSessions;
  tree: RailTree;
  rowActions: RailRowActions;
  rail: RailContextValue;
  context: AppContextValue;
  listHintsAvailable: boolean;
  dirtyScopes: SessionListDirtyScopes;
  activeSessionId: string | null;
}) {
  const { search, browseSortBy, mineOnly, needsYouOnly, browseStatus, hierarchyMode, appRows } =
    browsing;
  const { rootReadRevision } = pages;
  const {
    childPages,
    setChildPages,
    childPagesRef,
    childLoadEpoch,
    childRequestSequence,
    branchSummaryKeys,
    scheduledRunsHeads,
    activeBranchHydration,
  } = overrides;
  const { allSessions } = merged;
  const { branchParentsById, openSiteId } = tree;
  const { nodesById } = rowActions;

  // Manual state is separate from the small derived active-path expansion.
  // Polls can therefore never reopen a branch the user explicitly collapsed.
  const [manualExpanded, setManualExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [manualCollapsed, setManualCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  // How many older runs each expanded automation row shows; closing the row forgets it.
  const [runsRevealed, setRunsRevealed] = useState<ReadonlyMap<string, number>>(() => new Map());
  const scheduledRunsReveal = useMemo(
    () => ({
      revealed: runsRevealed,
      reveal: (sessionId: string, count: number) =>
        setRunsRevealed((current) => new Map(current).set(sessionId, count)),
    }),
    [runsRevealed],
  );
  const parentOf = useMemo(() => {
    const map = new Map<string, string>();
    const byId = new Set(allSessions.map((session) => session.id));
    for (const session of allSessions) {
      if (session.parentSessionId && byId.has(session.parentSessionId)) {
        map.set(session.id, session.parentSessionId);
      }
    }
    return map;
  }, [allSessions]);
  const activeAncestorIds = useMemo(
    () => sessionAncestorPath(activeSessionId, parentOf),
    [activeSessionId, parentOf],
  );
  const autoExpanded = useMemo(
    () => defaultExpandedAncestors(activeAncestorIds, manualCollapsed),
    [activeAncestorIds, manualCollapsed],
  );
  const expanded = useMemo(
    () => new Set([...manualExpanded, ...autoExpanded]),
    [autoExpanded, manualExpanded],
  );
  useEffect(() => {
    setManualExpanded(new Set());
    setManualCollapsed(new Set());
  }, [rail.workspaceId]);
  const branchReadRevision = useCallback(
    (parentId: string) =>
      listHintsAvailable
        ? Math.max(dirtyScopes.all, dirtyScopes.branches.get(parentId) ?? 0)
        : rootReadRevision,
    [listHintsAvailable, dirtyScopes, rootReadRevision],
  );
  // The root page counts a folded row under its own filters; a group window
  // under the group's, which travel with the count they produced.
  const rootSiteConversations =
    appRows && hierarchyMode && browseStatus !== "archived" ? "group" : "include";
  const scheduledRunsReadFilters = useCallback(
    (branchKey: string): ScheduledRunsReadFilters => {
      const head = scheduledRunsHeads.current.get(branchKey);
      const recorded = head ? scheduledRunsReadFiltersOf(head) : undefined;
      if (recorded) return recorded;
      return {
        ...(needsYouOnly ? { needsYouOnly: true } : {}),
        ...(mineOnly ? { mineOnly: true } : {}),
        ...(search ? { search } : {}),
        // `group` and the default list the same rows; only `include` adds.
        ...(rootSiteConversations === "include" ? { siteConversations: "include" as const } : {}),
      };
    },
    [needsYouOnly, mineOnly, search, rootSiteConversations, scheduledRunsHeads],
  );
  const loadChildPage = useCallback(
    async (
      parentSessionId: string,
      cursor?: string,
      options: {
        preserve?: readonly Session[] | undefined;
        feedbackVisible?: boolean | undefined;
      } = {},
    ): Promise<void> => {
      const epoch = childLoadEpoch.current;
      if (!branchSummaryKeys.current.has(parentSessionId)) {
        const parent = branchParentsById.current.get(parentSessionId);
        if (parent) {
          branchSummaryKeys.current.set(
            parentSessionId,
            sessionBranchSummaryKey(parent, branchReadRevision(parentSessionId)),
          );
        }
      }
      childRequestSequence.current += 1;
      const requestId = childRequestSequence.current;
      setChildPages((current) =>
        beginSessionBranchRequest(current, parentSessionId, requestId, cursor, {
          feedbackVisible: options.feedbackVisible,
        }),
      );
      try {
        const readGeneration = context.sessionChannelProjectionAuthority.beginRead();
        // A Site row's "children" are the Site's own root conversations.
        const siteRow = parseSiteRowKey(parentSessionId);
        // An automation row's older runs are roots too.
        const runsOf = parseScheduledRunsBranchKey(parentSessionId);
        const page = await readLoadedSessionBranchWindow(
          (pageCursor) =>
            context.client.listSessionSummaryPage(rail.workspaceId, {
              limit: 50,
              ...(siteRow
                ? {
                    parentSessionId: null,
                    originSiteId: siteRow.siteId,
                    ...(siteRow.channelId !== undefined ? { channelId: siteRow.channelId } : {}),
                    // Its conversations are roots: list exactly the set the
                    // Site row's count was computed over.
                    ...(needsYouOnly ? { needsYouOnly: true } : {}),
                    ...(mineOnly ? { mineOnly: true } : {}),
                  }
                : runsOf
                  ? {
                      parentSessionId: null,
                      scheduledTaskId: runsOf,
                      // Exactly the set the row's count covers.
                      ...scheduledRunsReadFilters(parentSessionId),
                    }
                  : // Work spawned by a Site conversation runs inside the Site too.
                    { parentSessionId, siteConversations: "include" as const }),
              ...(pageCursor ? { cursor: pageCursor } : {}),
              // Only active lists fold runs (see the root page).
              archiveStatus: runsOf ? "active" : browseStatus,
              // Runs are listed by when they started in every sort, so read
              // them in that order, the one their index serves.
              sortBy: runsOf ? "createdAt" : browseSortBy,
            }),
          cursor === undefined
            ? Math.max(50, childPagesRef.current.get(parentSessionId)?.channelGenerations.size ?? 0)
            : 1,
          cursor,
        );
        if (childLoadEpoch.current !== epoch) return;
        setChildPages((current) =>
          commitSessionBranchPage(
            current,
            parentSessionId,
            {
              sessions: page.sessions,
              nextCursor: page.nextCursor,
            },
            {
              append: cursor !== undefined,
              replaceWindow: cursor === undefined,
              preserve: options.preserve,
              requestId,
              readGeneration,
            },
          ),
        );
      } catch {
        if (childLoadEpoch.current !== epoch) return;
        setChildPages((current) => failSessionBranchRequest(current, parentSessionId, requestId));
      }
    },
    [
      context.client,
      context.sessionChannelProjectionAuthority,
      rail.workspaceId,
      branchReadRevision,
      browseSortBy,
      browseStatus,
      needsYouOnly,
      mineOnly,
      scheduledRunsReadFilters,
      childLoadEpoch,
      branchSummaryKeys,
      branchParentsById,
      childRequestSequence,
      setChildPages,
      childPagesRef,
    ],
  );
  // The active route supplies exact child + ancestor detail even before the
  // lazy branch query catches up. Commit that projection into the branch cache
  // and reconcile the complete sibling page once, so leaving the child route
  // cannot make the row disappear again.
  useEffect(() => {
    const active = context.session;
    if (!hierarchyMode || !active?.parentSessionId) {
      activeBranchHydration.current = null;
      return;
    }
    const cachedPage = childPagesRef.current.get(active.parentSessionId);
    setChildPages((current) => upsertSessionBranchChild(current, active));
    const hydrationKey = `${active.parentSessionId}:${active.id}`;
    if (activeBranchHydration.current === hydrationKey) return;
    activeBranchHydration.current = hydrationKey;
    if (!sessionBranchNeedsHydration(cachedPage)) return;
    void loadChildPage(active.parentSessionId, undefined, {
      preserve: [active],
      feedbackVisible: false,
    });
  }, [
    context.session,
    hierarchyMode,
    loadChildPage,
    activeBranchHydration,
    childPagesRef,
    setChildPages,
  ]);

  // Deep active routes auto-expand their ancestor path. Load every missing
  // parent page on that path, not just the active session's immediate siblings,
  // so leaving the route does not collapse lineage-only projections back out of
  // the durable rail hierarchy.
  useEffect(() => {
    if (!hierarchyMode) return;
    const activeParentSessionId = context.session?.parentSessionId ?? null;
    for (const parentId of autoExpanded) {
      if (parentId === activeParentSessionId) continue;
      const page = childPages.get(parentId);
      if (page && !page.stale) continue;
      const node = nodesById.get(parentId);
      const knownDirectChildren =
        node?.session.treeStats?.directChildren ?? node?.children.length ?? 0;
      if (knownDirectChildren > 0) {
        void loadChildPage(parentId, undefined, { feedbackVisible: false });
      }
    }
  }, [
    autoExpanded,
    childPages,
    context.session?.parentSessionId,
    hierarchyMode,
    loadChildPage,
    nodesById,
  ]);

  // Root pages carry bounded descendant summaries. Commit hints refresh only
  // dirty branches; legacy polling refreshes observation-only changes as before.
  // When a loaded branch's summary changes (notably directChildren after an
  // orchestrator spawn), refresh that exact branch instead of retaining its old
  // child list forever. This preserves root-only pagination and lazy hierarchy
  // while making newly authorized children durable sidebar state.
  useEffect(() => {
    const parentsById = new Map(allSessions.map((session) => [session.id, session]));
    const loadedParentIds = new Set(childPages.keys());
    const newlyStale = new Set<string>();
    for (const parentId of branchSummaryKeys.current.keys()) {
      if (!loadedParentIds.has(parentId)) branchSummaryKeys.current.delete(parentId);
    }
    for (const [parentId, page] of childPages) {
      const parent = parentsById.get(parentId);
      if (!parent) continue;
      const nextKey = sessionBranchSummaryKey(parent, branchReadRevision(parentId));
      const previousKey = branchSummaryKeys.current.get(parentId);
      const decision = sessionBranchSummaryDecision({
        previousKey,
        nextKey,
        loading: page.loading,
        expanded: expanded.has(parentId),
        stale: page.stale,
      });
      if (decision.acknowledge) branchSummaryKeys.current.set(parentId, nextKey);
      if (decision.refresh) {
        void loadChildPage(parentId, undefined, {
          feedbackVisible: false,
          preserve: context.session?.parentSessionId === parentId ? [context.session] : undefined,
        });
      } else if (decision.markStale) newlyStale.add(parentId);
    }
    if (newlyStale.size > 0) {
      setChildPages((current) => {
        const next = new Map(current);
        for (const parentId of newlyStale) {
          const page = next.get(parentId);
          if (page) next.set(parentId, { ...page, stale: true });
        }
        return next;
      });
    }
  }, [
    allSessions,
    childPages,
    context.session,
    expanded,
    loadChildPage,
    branchReadRevision,
    branchSummaryKeys,
    setChildPages,
  ]);
  // A loaded Site row follows its complete server summary: a new or newly
  // active conversation reloads an open Site and marks a closed one stale.
  const siteRowSummaryKeys = useRef(new Map<string, string>());
  useEffect(() => {
    const newlyStale = new Set<string>();
    for (const [key, page] of childPages) {
      if (!parseSiteRowKey(key)) continue;
      const summary = nodesById.get(key)?.siteSummary;
      // Membership and status always matter; activity time only when the
      // rows are ordered by it.
      const next = summary
        ? [
            summary.conversations,
            summary.total,
            summary.attention,
            summary.failed,
            summary.active,
            summary.queued,
            summary.waiting,
            summary.unread,
            browseSortBy === "updatedAt" ? summary.updatedAt : "",
          ].join(":")
        : "";
      const previous = siteRowSummaryKeys.current.get(key);
      if (page.loading) continue;
      siteRowSummaryKeys.current.set(key, next);
      if (previous === undefined || previous === next) continue;
      if (expanded.has(key)) void loadChildPage(key, undefined, { feedbackVisible: false });
      else if (!page.stale) newlyStale.add(key);
    }
    if (newlyStale.size === 0) return;
    setChildPages((current) => {
      const next = new Map(current);
      for (const key of newlyStale) {
        const page = next.get(key);
        if (page) next.set(key, { ...page, stale: true });
      }
      return next;
    });
  }, [childPages, expanded, loadChildPage, nodesById, browseSortBy, setChildPages]);
  // A loaded runs branch follows its automation row: a new run, a changed
  // count or other filters reload an open row's older runs (the row stays
  // open when a new run takes its place) and mark a closed one stale.
  const scheduledRunsSummaryKeys = useRef(new Map<string, string>());
  useEffect(() => {
    // The same row groupScheduledRuns keeps as the umbrella.
    const heads = new Map<string, Session>();
    for (const node of nodesById.values()) {
      const taskId = scheduledRunsOf(node.session) ? scheduledTaskIdOf(node.session) : null;
      if (!taskId) continue;
      const key = scheduledRunsBranchKey(taskId);
      const current = heads.get(key);
      if (!current || compareScheduledRuns(node.session, current) < 0) heads.set(key, node.session);
    }
    scheduledRunsHeads.current = heads;
    const newlyStale = new Set<string>();
    const reopened: Array<[string, string]> = [];
    for (const [key, page] of childPages) {
      if (!parseScheduledRunsBranchKey(key) || page.loading) continue;
      const head = heads.get(key);
      const runs = head ? scheduledRunsOf(head) : null;
      const next =
        head && runs
          ? JSON.stringify([
              head.id,
              runs.count,
              runs.truncated === true,
              scheduledRunsReadFilters(key),
            ])
          : "";
      const previous = scheduledRunsSummaryKeys.current.get(key);
      scheduledRunsSummaryKeys.current.set(key, next);
      if (previous === undefined || previous === next) continue;
      const previousHead = previous ? (JSON.parse(previous) as [string])[0] : null;
      const open = head && (expanded.has(head.id) || (previousHead && expanded.has(previousHead)));
      if (head && open) {
        if (previousHead && previousHead !== head.id && !expanded.has(head.id))
          reopened.push([previousHead, head.id]);
        void loadChildPage(key, undefined, { feedbackVisible: false });
      } else if (!page.stale) newlyStale.add(key);
    }
    if (reopened.length > 0)
      setManualExpanded((current) => {
        const next = new Set(current);
        for (const [previousHead, head] of reopened) {
          next.delete(previousHead);
          next.add(head);
        }
        return next;
      });
    // The runs shown stay shown: the previous head is now the newest of them.
    if (reopened.length > 0)
      setRunsRevealed((current) => {
        const next = new Map(current);
        for (const [previousHead, head] of reopened) {
          next.set(head, (next.get(previousHead) ?? SCHEDULED_RUNS_STEP) + 1);
          next.delete(previousHead);
        }
        return next;
      });
    if (newlyStale.size === 0) return;
    setChildPages((current) => {
      const next = new Map(current);
      for (const key of newlyStale) {
        const page = next.get(key);
        if (page) next.set(key, { ...page, stale: true });
      }
      return next;
    });
  }, [
    childPages,
    expanded,
    loadChildPage,
    nodesById,
    scheduledRunsReadFilters,
    scheduledRunsHeads,
    setChildPages,
  ]);
  const toggleExpand = useCallback(
    (sessionId: string) => {
      const opening = !expanded.has(sessionId);
      setManualExpanded((current) => {
        const next = new Set(current);
        if (opening) next.add(sessionId);
        else next.delete(sessionId);
        return next;
      });
      setManualCollapsed((current) => {
        const next = new Set(current);
        if (opening) next.delete(sessionId);
        else next.add(sessionId);
        return next;
      });
      if (!opening)
        setRunsRevealed((current) => {
          if (!current.has(sessionId)) return current;
          const next = new Map(current);
          next.delete(sessionId);
          return next;
        });
      const node = nodesById.get(sessionId);
      const knownDirectChildren = node?.siteGroup
        ? siteRowConversationCount(node)
        : (node?.session.treeStats?.directChildren ?? node?.children.length ?? 0);
      if (
        opening &&
        hierarchyMode &&
        knownDirectChildren > 0 &&
        (!childPages.has(sessionId) ||
          childPages.get(sessionId)?.failed === true ||
          childPages.get(sessionId)?.stale === true)
      ) {
        void loadChildPage(sessionId);
      }
      // A folded automation row also stands for its older runs.
      const runsTaskId =
        node && (scheduledRunsOf(node.session)?.count ?? 1) > 1
          ? scheduledTaskIdOf(node.session)
          : null;
      const runsKey = runsTaskId ? scheduledRunsBranchKey(runsTaskId) : null;
      if (
        opening &&
        runsKey &&
        (!childPages.has(runsKey) ||
          childPages.get(runsKey)?.failed === true ||
          childPages.get(runsKey)?.stale === true)
      ) {
        void loadChildPage(runsKey);
      }
    },
    [childPages, expanded, hierarchyMode, loadChildPage, nodesById],
  );
  // Opening one of a Site's conversations opens its Site row once per visit
  // to that Site, as a person's own expansion would: it stays open when
  // another session is selected, and closing it again is respected while
  // switching between the Site's conversations.
  const siteRouteExpansion = useRef<string | null>(null);
  useEffect(() => {
    if (!hierarchyMode || !openSiteId) {
      siteRouteExpansion.current = null;
      return;
    }
    // The Site itself is marked without opening its row.
    if (!activeSessionId || siteRouteExpansion.current === openSiteId) return;
    const rows = [...nodesById.values()].filter((node) => node.siteGroup?.siteId === openSiteId);
    if (rows.length === 0) return;
    siteRouteExpansion.current = openSiteId;
    for (const row of rows) if (!expanded.has(row.session.id)) toggleExpand(row.session.id);
  }, [activeSessionId, expanded, hierarchyMode, nodesById, openSiteId, toggleExpand]);

  return { runsRevealed, scheduledRunsReveal, expanded, loadChildPage, toggleExpand };
}

export type RailBranches = ReturnType<typeof useRailBranches>;
