import type { ChatSession } from "@opengeni/sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSessionLineage } from "../../../../hooks/use-session-lineage";
import type { AppContextValue } from "../../../app-context";
import {
  type SessionAttentionProjection,
  localSessionDeliveryAttentionCounts,
  subscribeToLocalSessionDeliveryAttention,
} from "../../../lib/session-attention";
import {
  type SessionChannelMoveOverrides,
  reconcileSessionChannelMovePointRead,
} from "../../../lib/session-channel-move";
import { cancelSessionRowRevealIntent } from "../../../lib/session-focus";
import type { SessionListDirtyScopes } from "../../../lib/session-list-dirty-scopes";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { subscribeToWorkspaceSessionListChanges } from "../../../lib/session-list-invalidation";
import { applySessionChannelProjection } from "../../../lib/session-pins";
import { appViewerKey } from "../../../lib/viewer-key";
import type { RailContextValue } from "../rail-context";
import type { PinOverride } from "./actions";
import type { RailBrowsing } from "./browsing";
import type { RailFillTarget } from "./fill";
import type { GroupWindows, PendingSessionFocus } from "./group-windows";
import type { ChildPageState, RailPages } from "./pages";

/** Changes shown at once, before the server's list confirms them. */
export function useRailOverrides({
  browsing,
  pages,
  windows,
  rail,
  context,
  listHintsAvailable,
  dirtyScopes,
  setContextSession,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  rail: RailContextValue;
  context: AppContextValue;
  listHintsAvailable: boolean;
  dirtyScopes: SessionListDirtyScopes;
  setContextSession: Dispatch<SetStateAction<ChatSession | null>>;
  activeSessionId: string | null;
}) {
  const { browseSortBy, mineOnly, needsYouOnly, browseStatus, hierarchyMode } = browsing;
  const { setArchivedSiteIds, rootPage, refreshSessionPages } = pages;
  const { pageGeneration, setArchiveWindowReductions, archiveFillFreeze } = windows;

  const fillTargetsRef = useRef<RailFillTarget[]>([]);
  // Only a route transition or keyboard navigation may reveal a row. Polls and
  // pagination replace `flat` too, so a derived focus index is not itself
  // permission to move this scroll container.
  const rowRevealIntent = useRef<string | null>(activeSessionId);
  const [childPages, setChildPages] = useState<ReadonlyMap<string, ChildPageState>>(
    () => new Map(),
  );
  const childPagesRef = useRef(childPages);
  childPagesRef.current = childPages;
  const childLoadEpoch = useRef(0);
  const childRequestSequence = useRef(0);
  const branchSummaryKeys = useRef(new Map<string, string>());
  // The row each automation's runs branch hangs from, by branch key.
  const scheduledRunsHeads = useRef(new Map<string, Session>());
  const activeBranchHydration = useRef<string | null>(null);
  useEffect(() => {
    childLoadEpoch.current += 1;
    branchSummaryKeys.current.clear();
    activeBranchHydration.current = null;
    setChildPages(new Map());
    // Site rows list root conversations, so the root filters scope them too.
  }, [rail.workspaceId, hierarchyMode, browseSortBy, browseStatus, needsYouOnly, mineOnly]);
  // Short-lived optimistic projections only. The page returned by the server
  // remains canonical; after each mutation we replace the projection with that
  // returned row and refresh once to reconcile tabs/devices/offline recovery.
  // Site rows: this person's pins in flight, and Sites archived from this rail
  // (kept until restored or opened, so a loaded conversation never rebuilds
  // the hidden row).
  const [sitePinOverrides, setSitePinOverrides] = useState<
    ReadonlyMap<string, { pinned: boolean; pinnedAt: string | null; operation: number }>
  >(() => new Map());
  // Site rows moved to another project, keyed by Site and source project,
  // shown at once while the move is in flight; the next read confirms it.
  const [siteMoveOverrides, setSiteMoveOverrides] = useState<
    ReadonlyMap<string, { channelId: string | null; operation: number }>
  >(() => new Map());
  const siteArchivesInFlight = useRef(new Map<string, number>());
  // A Site the server lists again was restored (here or elsewhere): stop
  // hiding it, unless this rail is still archiving it.
  useEffect(() => {
    const listed = rootPage.siteGroups;
    if (!listed) return;
    const listedIds = new Set(listed.map((group) => group.siteId));
    setArchivedSiteIds((current) => {
      let next: Set<string> | null = null;
      for (const siteId of current) {
        if (!listedIds.has(siteId) || siteArchivesInFlight.current.has(siteId)) continue;
        next ??= new Set(current);
        next.delete(siteId);
      }
      return next ?? current;
    });
  }, [rootPage.siteGroups, setArchivedSiteIds]);
  const [pinOverrides, setPinOverrides] = useState<ReadonlyMap<string, PinOverride>>(
    () => new Map(),
  );
  const [channelMoveOverrides, setChannelMoveOverrides] = useState<SessionChannelMoveOverrides>(
    () => new Map(),
  );
  const acceptedChannelReadRevision = useSyncExternalStore(
    context.sessionChannelProjectionAuthority.subscribe,
    context.sessionChannelProjectionAuthority.getRevision,
    context.sessionChannelProjectionAuthority.getRevision,
  );
  useEffect(
    () =>
      context.sessionChannelProjectionAuthority.subscribe((accepted) => {
        if (!accepted) return;
        if (accepted.workspaceId !== rail.workspaceId) return;
        setChannelMoveOverrides((current) => {
          const override = current.get(accepted.id);
          return override?.committed
            ? reconcileSessionChannelMovePointRead(
                current,
                accepted.id,
                override.operation,
                accepted,
              )
            : current;
        });
        // The route records an exact read before merging its full detail
        // projection. Apply the accepted channel immediately so that merge
        // cannot preserve an older committed move owner in the same batch.
        setContextSession((current) => applySessionChannelProjection(current, accepted));
      }),
    [context.sessionChannelProjectionAuthority, rail.workspaceId, setContextSession],
  );
  const [archiveTransitions, setArchiveTransitions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [attentionOverrides, setAttentionOverrides] = useState<
    ReadonlyMap<string, SessionAttentionProjection>
  >(() => new Map());
  const [localDeliveryAttention, setLocalDeliveryAttention] = useState<ReadonlyMap<string, number>>(
    () => localSessionDeliveryAttentionCounts(rail.workspaceId),
  );
  useEffect(() => {
    const refreshLocalDeliveryAttention = () => {
      setLocalDeliveryAttention(localSessionDeliveryAttentionCounts(rail.workspaceId));
    };
    refreshLocalDeliveryAttention();
    return subscribeToLocalSessionDeliveryAttention(refreshLocalDeliveryAttention);
  }, [rail.workspaceId]);
  const archivedWindowRows = useRef(new Map<string, string[]>());
  useEffect(() => {
    archivedWindowRows.current.clear();
  }, [pageGeneration]);
  const preserveArchiveWindow = useCallback(
    (sessionId: string, archived: boolean, capturedKeys?: string[]) => {
      if (archived && archivedWindowRows.current.has(sessionId)) return;
      const keys = archived
        ? (capturedKeys ??
          fillTargetsRef.current
            .filter((target) => target.visibleSessionIds.includes(sessionId))
            .map((target) => target.key))
        : (archivedWindowRows.current.get(sessionId) ?? []);
      if (archived) archivedWindowRows.current.set(sessionId, keys);
      else archivedWindowRows.current.delete(sessionId);
      if (keys.length === 0) return;
      const height = listRef.current?.closest<HTMLElement>(
        "[data-rail-scroll-viewport]",
      )?.clientHeight;
      if (height !== undefined) archiveFillFreeze.current = { generation: pageGeneration, height };
      setArchiveWindowReductions((current) => {
        const counts = new Map(current.generation === pageGeneration ? current.counts : []);
        for (const key of keys)
          counts.set(key, Math.max(0, (counts.get(key) ?? 0) + (archived ? 1 : -1)));
        return { generation: pageGeneration, counts };
      });
    },
    [pageGeneration, archiveFillFreeze, setArchiveWindowReductions],
  );
  const archiving = useRef(new Set<string>());
  useEffect(
    () =>
      subscribeToWorkspaceSessionListChanges(rail.workspaceId, (invalidation) => {
        // The archive callback below already awaits this refresh while holding
        // its optimistic transition. Other mounted producers, including For
        // You Dismiss/Stop, need the same prompt re-read immediately.
        if (archiving.current.has(invalidation.sessionId)) return;
        if (invalidation.archived !== undefined)
          preserveArchiveWindow(invalidation.sessionId, invalidation.archived);
        void refreshSessionPages(null, [invalidation.sessionId]);
      }),
    [rail.workspaceId, refreshSessionPages, preserveArchiveWindow],
  );
  const moveRequestOwner = useRef({});
  const pinOperation = useRef(0);
  const focusRestoreOperation = useRef(0);
  const pinning = useRef(new Set<string>());
  const listRef = useRef<HTMLDivElement>(null);
  // The Apps section's list, when apps have a section of their own: its rows
  // follow the list's in keyboard order.
  const appsListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = listRef.current?.closest("[data-rail-scroll-viewport]");
    if (!viewport) return;
    const cancelReveal = () => cancelSessionRowRevealIntent(rowRevealIntent);
    viewport.addEventListener("wheel", cancelReveal, { passive: true });
    viewport.addEventListener("touchstart", cancelReveal, { passive: true });
    viewport.addEventListener("pointerdown", cancelReveal);
    return () => {
      viewport.removeEventListener("wheel", cancelReveal);
      viewport.removeEventListener("touchstart", cancelReveal);
      viewport.removeEventListener("pointerdown", cancelReveal);
    };
  }, []);
  const pendingSessionFocus = useRef<PendingSessionFocus | null>(null);
  const [focusRestoreRevision, setFocusRestoreRevision] = useState(0);
  const channelMoveProbes = useRef(
    new Map<string, { operation: number; promise: Promise<void> }>(),
  );
  const rootChannelProjectionOwner = useRef({});
  const continuationChannelProjectionOwner = useRef({});
  const branchChannelProjectionOwner = useRef({});
  const pinsChannelProjectionOwner = useRef({});
  const lineageChannelProjectionOwner = useRef({});
  const moveChannelProjectionOwner = useRef({});
  const activeLineage = useSessionLineage(context.session?.id ?? null, {
    pollIntervalMs: listHintsAvailable ? undefined : 30_000,
    beginRead: context.sessionChannelProjectionAuthority.beginRead,
    viewer: appViewerKey(context),
  });
  const lineageDirtyRevision = Math.max(
    dirtyScopes.all,
    dirtyScopes.branches.get(context.session?.rootSessionId ?? context.session?.id ?? "") ?? 0,
  );
  const refreshLineage = activeLineage.refresh;
  useEffect(() => {
    if (listHintsAvailable && lineageDirtyRevision > 0) void refreshLineage();
  }, [listHintsAvailable, lineageDirtyRevision, refreshLineage]);
  const lineageChannelAuthoritySessions = useMemo(
    () => activeLineage.lineage?.ancestors ?? [],
    [activeLineage.lineage?.ancestors],
  );
  const loadedChildren = useMemo(
    () => [...childPages.values()].flatMap((page) => page.sessions),
    [childPages],
  );

  return {
    fillTargetsRef,
    rowRevealIntent,
    childPages,
    setChildPages,
    childPagesRef,
    childLoadEpoch,
    childRequestSequence,
    branchSummaryKeys,
    scheduledRunsHeads,
    activeBranchHydration,
    sitePinOverrides,
    setSitePinOverrides,
    siteMoveOverrides,
    setSiteMoveOverrides,
    siteArchivesInFlight,
    pinOverrides,
    setPinOverrides,
    channelMoveOverrides,
    setChannelMoveOverrides,
    acceptedChannelReadRevision,
    archiveTransitions,
    setArchiveTransitions,
    attentionOverrides,
    setAttentionOverrides,
    localDeliveryAttention,
    preserveArchiveWindow,
    archiving,
    moveRequestOwner,
    pinOperation,
    focusRestoreOperation,
    pinning,
    listRef,
    appsListRef,
    pendingSessionFocus,
    focusRestoreRevision,
    setFocusRestoreRevision,
    channelMoveProbes,
    rootChannelProjectionOwner,
    continuationChannelProjectionOwner,
    branchChannelProjectionOwner,
    pinsChannelProjectionOwner,
    lineageChannelProjectionOwner,
    moveChannelProjectionOwner,
    activeLineage,
    refreshLineage,
    lineageChannelAuthoritySessions,
    loadedChildren,
  };
}

export type RailOverrides = ReturnType<typeof useRailOverrides>;
