import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { AppContextValue } from "../../../app-context";
import {
  readChatDirectory,
  rememberChats,
  setSidebarOrder,
} from "../../../lib/actions/chat-directory";
import { rememberSidebarSites } from "../../../lib/actions/site-directory";
import {
  createSessionFocusCompletion,
  sessionFocusAttribute,
  shouldRestoreSessionFocus,
} from "../../../lib/session-focus";
import { sessionPaginationProjectGroup } from "../../../lib/session-group-pagination";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { sessionDisplayTitle } from "../../../lib/session-rename";
import { visibleForestRows, visibleTreeRows } from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { PinFn } from "./actions";
import type { RailBranches } from "./branches";
import type { RailBrowsing } from "./browsing";
import { sessionRowRoots } from "./empty-states";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import { type RailPages, findSessionTreeNode } from "./pages";
import type { RailProjectActions } from "./project-actions";
import type { RailSessions } from "./sessions";
import type { RailTree } from "./tree";

/** The rows in the order they appear, and pinning them. */
export function useRailRows({
  browsing,
  pages,
  windows,
  overrides,
  merged,
  tree,
  projectActions,
  branches,
  rail,
  context,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  merged: RailSessions;
  tree: RailTree;
  projectActions: RailProjectActions;
  branches: RailBranches;
  rail: RailContextValue;
  context: AppContextValue;
  activeSessionId: string | null;
}) {
  const { mineOnly, needsYouOnly, browseStatus, hierarchyMode, channelMode } = browsing;
  const { rootPage, sessions, pinned, refreshSessionPages } = pages;
  const { visibleNodesForGroup, archiveExpanded, announcePinResult } = windows;
  const {
    setPinOverrides,
    pinOperation,
    focusRestoreOperation,
    pinning,
    listRef,
    appsListRef,
    pendingSessionFocus,
    focusRestoreRevision,
    setFocusRestoreRevision,
  } = overrides;
  const { allSessions } = merged;
  const {
    archivedNodes,
    visibleForest,
    pinnedNodes,
    appsSectionNodes,
    pinnedChatNodes,
    channelSections,
  } = tree;
  const { collapsedChannelSections } = projectActions;
  const { runsRevealed, expanded } = branches;

  const visibleRows = useMemo(() => {
    const seen = new Set<string>();
    // Channel mode replaces the ordinary recency forest with channel sections;
    // the flattened order must match the rendered order or arrow keys drift.
    const ordinaryRows = channelMode
      ? channelSections.flatMap((section) =>
          !collapsedChannelSections.has(section.key)
            ? visibleTreeRows(
                visibleNodesForGroup(
                  sessionPaginationProjectGroup(section.channelId, section.name).key,
                  section.sessions,
                ),
                expanded,
                activeSessionId,
                runsRevealed,
              )
            : (() => {
                const selected = findSessionTreeNode(section.sessions, activeSessionId);
                return selected ? [{ node: selected, depth: 0 }] : [];
              })(),
        )
      : visibleForestRows(visibleForest, expanded, activeSessionId, runsRevealed);
    const archiveRows =
      browseStatus === "active"
        ? []
        : archiveExpanded
          ? visibleTreeRows(
              visibleNodesForGroup("archived", archivedNodes),
              expanded,
              activeSessionId,
              runsRevealed,
            )
          : (() => {
              const selected = findSessionTreeNode(archivedNodes, activeSessionId);
              return selected ? [{ node: selected, depth: 0 }] : [];
            })();
    // The Apps section comes after the list.
    const appSectionRows = appsSectionNodes
      ? visibleTreeRows(appsSectionNodes.shown, expanded, activeSessionId, runsRevealed)
      : [];
    return [
      ...visibleTreeRows(pinnedNodes, expanded, activeSessionId, runsRevealed),
      ...ordinaryRows,
      ...archiveRows,
      ...appSectionRows,
    ].filter(({ node }) => {
      if (seen.has(node.session.id)) return false;
      seen.add(node.session.id);
      return true;
    });
  }, [
    activeSessionId,
    appsSectionNodes,
    archiveExpanded,
    archivedNodes,
    browseStatus,
    channelMode,
    channelSections,
    expanded,
    collapsedChannelSections,
    visibleForest,
    visibleNodesForGroup,
    pinnedNodes,
    runsRevealed,
  ]);
  const flat = useMemo<Session[]>(() => visibleRows.map((row) => row.node.session), [visibleRows]);

  // The ⌘K menu answers from the chats loaded here, and next or previous chat
  // and ⌘1 to ⌘9 follow the order shown here.
  const directorySubject = context.accessContext.subjectId;
  useEffect(() => {
    rememberChats(directorySubject, [...pinned, ...sessions]);
  }, [directorySubject, pinned, sessions]);
  // ⌘K lists the Site rows shown here too: recent ones before anything is
  // typed, and the ones whose title matches. Filtered views (archived, needs
  // you, mine only) are left out so they never replace the full list.
  const sidebarSiteGroups =
    hierarchyMode && browseStatus !== "archived" && !needsYouOnly && !mineOnly
      ? rootPage.siteGroups
      : null;
  useEffect(() => {
    if (sidebarSiteGroups)
      rememberSidebarSites(directorySubject, rail.workspaceId, sidebarSiteGroups);
  }, [directorySubject, rail.workspaceId, sidebarSiteGroups]);
  useEffect(() => {
    setSidebarOrder(
      directorySubject,
      rail.workspaceId,
      flat.map((session) => session.id),
      pinnedChatNodes.map((node) => node.session.id),
    );
  }, [directorySubject, rail.workspaceId, flat, pinnedChatNodes]);
  // ⌘1 to ⌘9 open the pinned chats in the order shown; holding ⌘ shows which.
  const pinnedJumpNumbers = useMemo(
    () => new Map(pinnedChatNodes.slice(0, 9).map((node, index) => [node.session.id, index + 1])),
    [pinnedChatNodes],
  );
  // A pinned sub-agent chat sits in Pinned away from its parent, so its row
  // says which chat it belongs to, when that chat is known here.
  const pinnedParentTitlesRef = useRef<ReadonlyMap<string, string>>(new Map());
  const pinnedParentTitles = useMemo(() => {
    const titles = new Map<string, string>();
    const pinnedChildren = pinnedChatNodes.filter((node) => node.session.parentSessionId !== null);
    if (pinnedChildren.length > 0) {
      const loaded = new Map([...allSessions, ...pinned].map((session) => [session.id, session]));
      const known = readChatDirectory(directorySubject, rail.workspaceId).rows;
      for (const { session } of pinnedChildren) {
        const parentId = session.parentSessionId!;
        const parent = loaded.get(parentId);
        const title = parent ? sessionDisplayTitle(parent) : known.get(parentId)?.title;
        if (title) titles.set(session.id, title);
      }
    }
    // The same titles keep the same map, so pinned rows don't re-render for nothing.
    const previous = pinnedParentTitlesRef.current;
    if (
      previous.size === titles.size &&
      [...titles].every(([id, title]) => previous.get(id) === title)
    ) {
      return previous;
    }
    pinnedParentTitlesRef.current = titles;
    return titles;
  }, [allSessions, directorySubject, pinned, pinnedChatNodes, rail.workspaceId]);

  useLayoutEffect(() => {
    const pending = pendingSessionFocus.current;
    const roots = sessionRowRoots(listRef.current, appsListRef.current);
    if (!pending || roots.length === 0) return;
    const operation = pending.operation;
    let cancelled = false;
    let frame: number | null = null;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const restore = () => {
      if (cancelled) return;
      const current = pendingSessionFocus.current;
      if (!current || current.operation !== operation) return;
      const attribute = sessionFocusAttribute(current.target);
      const destinations = roots
        .flatMap((root) => [...root.querySelectorAll<HTMLElement>(`[${attribute}]`)])
        .filter((element) => element.getAttribute(attribute) === current.sessionId);
      const actionMode =
        current.target === "actions" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(pointer: coarse)").matches
          ? "overflow"
          : "quick";
      const destination =
        current.target === "actions"
          ? destinations.find(
              (element) =>
                element.getAttribute("data-session-actions-mode") === actionMode &&
                (actionMode === "overflow" ||
                  !current.action ||
                  element.getAttribute("data-session-action") === current.action),
            )
          : destinations[0];
      if (
        destination &&
        shouldRestoreSessionFocus(
          document.activeElement as HTMLElement | null,
          destination,
          current.sessionId,
          document.body,
        )
      ) {
        try {
          destination.focus({ preventScroll: true });
        } catch {
          // A concurrent query transition can remove the destination between
          // the connectivity check and focus(). The next fenced attempt is the
          // only safe recovery; never fall back to an unrelated element.
        }
      }
    };
    const finish = createSessionFocusCompletion(pendingSessionFocus, restore);

    // Layout handles the optimistic/rollback commit. The microtask lets
    // Radix finish its close bookkeeping, and rAF handles the post-animation
    // remount; every attempt is fenced to this exact operation.
    restore();
    queueMicrotask(() => {
      restore();
      if (cancelled) return;
      if (typeof window.requestAnimationFrame === "function") {
        frame = window.requestAnimationFrame(finish);
      } else {
        timeout = setTimeout(finish, 0);
      }
    });

    return () => {
      cancelled = true;
      if (frame !== null) window.cancelAnimationFrame(frame);
      if (timeout !== null) clearTimeout(timeout);
    };
  }, [flat, focusRestoreRevision, pendingSessionFocus, listRef, appsListRef]);

  const onPin = useCallback<PinFn>(
    async (target, nextPinned, restoreFocusTo = "row") => {
      if (pinning.current.has(target.id)) {
        return target;
      }
      const acceptedTransition = context.captureWorkspaceInvocation(target.workspaceId);
      if (!acceptedTransition) return null;
      pinning.current.add(target.id);
      const operation = ++pinOperation.current;
      const focusOperation = ++focusRestoreOperation.current;
      // An optimistic pin moves the row between different group subtrees. That
      // remounts the Radix menu trigger before Radix can restore keyboard focus.
      // Keep the intended destination through the whole request so a failed
      // mutation that rolls the row back also restores focus after its remount.
      pendingSessionFocus.current = {
        sessionId: target.id,
        operation: focusOperation,
        target: restoreFocusTo,
        settled: false,
      };
      const optimistic: Session = {
        ...target,
        pinned: nextPinned,
        pinnedAt: nextPinned ? new Date().toISOString() : null,
        pinVersion: (target.pinVersion ?? 0) + 1,
      };
      setPinOverrides((current) =>
        new Map(current).set(target.id, { session: optimistic, operation }),
      );
      try {
        const updated = await context.updateSessionPin(
          target.workspaceId,
          target.id,
          nextPinned,
          target.pinVersion ?? 0,
        );
        if (!context.ownsWorkspaceInvocation(target.workspaceId, acceptedTransition)) return null;
        if (updated) {
          setPinOverrides((current) => {
            if (current.get(target.id)?.operation !== operation) return current;
            return new Map(current).set(target.id, {
              session: updated,
              operation,
            });
          });
        }
        await refreshSessionPages(null, [target.id]);
        if (!context.ownsWorkspaceInvocation(target.workspaceId, acceptedTransition)) return null;
        const label = sessionDisplayTitle(target);
        announcePinResult(
          updated
            ? `${nextPinned ? "Pinned" : "Unpinned"} ${label}.`
            : `${label} was not ${nextPinned ? "pinned" : "unpinned"}. Server state refreshed.`,
        );
        return updated;
      } finally {
        pinning.current.delete(target.id);
        const pending = pendingSessionFocus.current;
        if (pending?.sessionId === target.id && pending.operation === focusOperation) {
          pending.settled = true;
          setFocusRestoreRevision((current) => current + 1);
        }
        setPinOverrides((current) => {
          if (current.get(target.id)?.operation !== operation) return current;
          const next = new Map(current);
          next.delete(target.id);
          return next;
        });
      }
    },
    [
      announcePinResult,
      context,
      refreshSessionPages,
      pinning,
      pinOperation,
      focusRestoreOperation,
      pendingSessionFocus,
      setPinOverrides,
      setFocusRestoreRevision,
    ],
  );

  return { flat, pinnedJumpNumbers, pinnedParentTitles, onPin };
}

export type RailRows = ReturnType<typeof useRailRows>;
