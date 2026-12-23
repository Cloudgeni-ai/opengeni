import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppContextValue } from "../../../app-context";
import { pinLiveAnnouncement } from "../../../lib/pin-live-announcement";
import type { SessionFocusTarget } from "../../../lib/session-focus";
import {
  SESSION_GROUP_VISIBLE_STEP,
  sessionGroupWindowNodes,
} from "../../../lib/session-group-window";
import {
  readSessionGroupWindows,
  sessionGroupWindowMemoryId,
  writeSessionGroupWindows,
} from "../../../lib/session-group-window-memory";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import {
  activeSessionContinuation,
  advanceSessionPageIdentity,
  authoritativeSessionContinuationChannels,
  type emptySessionContinuation,
} from "../../../lib/session-pagination";
import type { SessionTreeNode } from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { RailBrowsing } from "./browsing";
import type { RailPages } from "./pages";

export type PendingSessionFocus = {
  sessionId: string;
  operation: number;
  target: SessionFocusTarget;
  action?: "archive" | undefined;
  settled: boolean;
};

/** How many rows each group shows and the extra pages loaded for it. */
export function useGroupWindows({
  browsing,
  pages,
  rail,
  context,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  rail: RailContextValue;
  context: AppContextValue;
  activeSessionId: string | null;
}) {
  const { search, browseStatus } = browsing;
  const { sessions, rootReadRevision, rootReadGeneration, paginationKey } = pages;

  const paginationIdentity = useRef({ key: paginationKey, generation: 0 });
  paginationIdentity.current = advanceSessionPageIdentity(
    paginationIdentity.current,
    paginationKey,
  );
  const pageGeneration = paginationIdentity.current.generation;
  // Manual Show more windows survive leaving the rail (for example Settings)
  // in this tab. Each person/workspace remembers the current view only.
  const groupWindowMemoryId = sessionGroupWindowMemoryId(
    context.accessContext.subjectId,
    rail.workspaceId,
  );
  const restoredGroupWindows = useMemo(
    () => readSessionGroupWindows(groupWindowMemoryId, paginationKey),
    [groupWindowMemoryId, paginationKey],
  );
  const [groupWindows, setGroupWindows] = useState<{
    generation: number;
    memoryId: string;
    counts: ReadonlyMap<string, number>;
  }>(() => ({ generation: -1, memoryId: "", counts: new Map() }));
  const activeGroupWindows =
    groupWindows.generation === pageGeneration && groupWindows.memoryId === groupWindowMemoryId
      ? groupWindows.counts
      : restoredGroupWindows;
  useEffect(() => {
    if (groupWindows.generation !== pageGeneration) return;
    if (groupWindows.memoryId !== groupWindowMemoryId) return;
    writeSessionGroupWindows(groupWindowMemoryId, paginationKey, groupWindows.counts);
  }, [groupWindowMemoryId, groupWindows, pageGeneration, paginationKey]);
  // Extra rows that use spare rail height, planned from measured layout.
  // Manual disclosure (groupWindows) stacks on top of this fill.
  const [groupFill, setGroupFill] = useState<{
    generation: number;
    counts: ReadonlyMap<string, number>;
  }>(() => ({ generation: pageGeneration, counts: new Map() }));
  const fillCountForGroup = useCallback(
    (key: string) =>
      (groupFill.generation === pageGeneration ? groupFill.counts.get(key) : undefined) ?? 0,
    [groupFill, pageGeneration],
  );
  const [archiveWindowReductions, setArchiveWindowReductions] = useState<{
    generation: number;
    counts: ReadonlyMap<string, number>;
  }>({ generation: -1, counts: new Map() });
  const archiveFillFreeze = useRef<{ generation: number; height: number } | null>(null);
  // Show less holds that group's automatic fill where it was, so fill does
  // not take the freed rows straight back. Its next Show more releases it.
  const fillHolds = useRef<{ generation: number; counts: Map<string, number> }>({
    generation: -1,
    counts: new Map(),
  });
  const archiveReduction = useCallback(
    (key: string) =>
      archiveWindowReductions.generation === pageGeneration
        ? (archiveWindowReductions.counts.get(key) ?? 0)
        : 0,
    [archiveWindowReductions, pageGeneration],
  );
  const baseCountForGroup = useCallback(
    (key: string) => activeGroupWindows.get(key) ?? SESSION_GROUP_VISIBLE_STEP,
    [activeGroupWindows],
  );
  const visibleCountForGroup = useCallback(
    (key: string) =>
      Math.max(0, baseCountForGroup(key) + fillCountForGroup(key) - archiveReduction(key)),
    [baseCountForGroup, fillCountForGroup, archiveReduction],
  );
  const visibleNodesForGroup = useCallback(
    (key: string, nodes: SessionTreeNode[]) =>
      search
        ? nodes
        : sessionGroupWindowNodes(
            nodes,
            visibleCountForGroup(key),
            activeSessionId,
            archiveReduction(key) > 0 ? 0 : SESSION_GROUP_VISIBLE_STEP,
          ),
    [activeSessionId, search, visibleCountForGroup, archiveReduction],
  );
  const [archiveFolder, setArchiveFolder] = useState({
    generation: pageGeneration,
    expanded: browseStatus === "archived",
  });
  const archiveExpanded =
    archiveFolder.generation === pageGeneration
      ? archiveFolder.expanded
      : browseStatus === "archived";
  const [groupContinuations, setGroupContinuations] = useState<
    ReadonlyMap<string, ReturnType<typeof emptySessionContinuation>>
  >(() => new Map());
  const groupContinuationsRef = useRef(groupContinuations);
  groupContinuationsRef.current = groupContinuations;
  const activeGroupContinuations = useMemo(
    () =>
      [...groupContinuations].map(
        ([key, state]) => [key, activeSessionContinuation(state, pageGeneration)] as const,
      ),
    [groupContinuations, pageGeneration],
  );
  const [archiveOverrides, setArchiveOverrides] = useState<
    ReadonlyMap<string, { session: Session; completedGeneration: number }>
  >(() => new Map());
  const archiveMembershipEvidence = useMemo(() => {
    const evidence = new Map([...archiveOverrides].map(([id, receipt]) => [id, receipt.session]));
    // A retained first page can overlap a newer continuation. Preserve its
    // versioned archive decision separately from whole-row merge priority;
    // channel membership still follows its independent read authority below.
    const continuationSessions = activeGroupContinuations.flatMap(
      ([, continuation]) => continuation.sessions,
    );
    for (const session of [...sessions, ...continuationSessions]) {
      const previous = evidence.get(session.id);
      if (!previous || (session.archiveVersion ?? 0) > (previous.archiveVersion ?? 0)) {
        evidence.set(session.id, session);
      }
    }
    return evidence;
  }, [activeGroupContinuations, archiveOverrides, sessions]);
  const archiveReadEvidence = useMemo(() => {
    const rowReadGenerations = new Map<string, number>();
    for (const [, continuation] of activeGroupContinuations) {
      for (const [id, generation] of continuation.channelGenerations) {
        rowReadGenerations.set(id, Math.max(rowReadGenerations.get(id) ?? 0, generation));
      }
    }
    for (const session of sessions) {
      // The shared first page can predate an accepted overlapping continuation.
      // Preserve the newest membership proof for each row, not source priority.
      rowReadGenerations.set(
        session.id,
        Math.max(rowReadGenerations.get(session.id) ?? 0, rootReadGeneration),
      );
    }
    return {
      rowReadGenerations,
      completedGenerations: new Map(
        [...archiveOverrides].map(([id, receipt]) => [id, receipt.completedGeneration]),
      ),
    };
  }, [activeGroupContinuations, archiveOverrides, rootReadGeneration, sessions]);
  useEffect(() => {
    setArchiveOverrides(new Map());
  }, [rail.workspaceId]);
  const extraSessions = useMemo(() => {
    const rows = new Map<string, Session>();
    for (const [, continuation] of activeGroupContinuations) {
      for (const session of continuation.sessions) rows.set(session.id, session);
    }
    return [...rows.values()];
  }, [activeGroupContinuations]);
  const authoritativeExtraSessionEvidence = useMemo(
    () =>
      activeGroupContinuations.flatMap(([, continuation]) =>
        authoritativeSessionContinuationChannels(
          continuation,
          pageGeneration,
          rootReadRevision,
          rootReadGeneration,
        ),
      ),
    [activeGroupContinuations, pageGeneration, rootReadGeneration, rootReadRevision],
  );
  const deletedRootIds = useRef(new Set<string>());
  useEffect(() => {
    deletedRootIds.current.clear();
  }, [rail.workspaceId]);
  const groupLoadAttempts = useRef(new Map<string, number>());
  const groupLoadingRef = useRef(new Map<string, number>());
  const groupRefreshing = useRef(new Set<string>());
  const [groupLoadingGenerations, setGroupLoadingGenerations] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const [announcement, setAnnouncement] = useState("");
  const pinAnnouncementSequence = useRef(0);
  const announcePinResult = useCallback((message: string) => {
    pinAnnouncementSequence.current += 1;
    setAnnouncement(pinLiveAnnouncement(message, pinAnnouncementSequence.current));
  }, []);

  return {
    paginationIdentity,
    pageGeneration,
    groupWindowMemoryId,
    restoredGroupWindows,
    setGroupWindows,
    setGroupFill,
    fillCountForGroup,
    setArchiveWindowReductions,
    archiveFillFreeze,
    fillHolds,
    archiveReduction,
    baseCountForGroup,
    visibleCountForGroup,
    visibleNodesForGroup,
    setArchiveFolder,
    archiveExpanded,
    groupContinuations,
    setGroupContinuations,
    groupContinuationsRef,
    activeGroupContinuations,
    setArchiveOverrides,
    archiveMembershipEvidence,
    archiveReadEvidence,
    extraSessions,
    authoritativeExtraSessionEvidence,
    deletedRootIds,
    groupLoadAttempts,
    groupLoadingRef,
    groupRefreshing,
    groupLoadingGenerations,
    setGroupLoadingGenerations,
    announcement,
    setAnnouncement,
    announcePinResult,
  };
}

export type GroupWindows = ReturnType<typeof useGroupWindows>;
