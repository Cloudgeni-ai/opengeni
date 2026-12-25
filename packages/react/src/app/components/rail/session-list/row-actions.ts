import { OpenGeniApiError } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { userErrorText } from "../../../../ui/api-error";
import type { AppContextValue } from "../../../app-context";
import { rememberChats } from "../../../lib/actions/chat-directory";
import { requestSessionArchive } from "../../../lib/archive-session";
import type { NavigateFunction } from "../../../lib/navigation";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { notifySessionListChanged } from "../../../lib/session-list-invalidation";
import { applySessionArchiveProjection } from "../../../lib/session-pagination";
import { sessionDisplayTitle } from "../../../lib/session-rename";
import type { SessionSiteOrigin } from "../../../lib/session-site-origin";
import { type SessionTreeNode, siteRowKey } from "../../../lib/sessions-group";
import { publishSiteSidebarBridge } from "../../../lib/site-sidebar-bridge";
import { toast } from "../../../lib/toast";
import type { Session as SessionDetails } from "../../../types";
import type { RailContextValue } from "../rail-context";
import type { SiteRowActions } from "../site-session-group-heading";
import type { ArchiveFn, UpdateAttentionFn } from "./actions";
import type { RailBrowsing } from "./browsing";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import type { RailPages } from "./pages";
import type { RailProjectActions } from "./project-actions";
import type { RailTree } from "./tree";

/** Archiving, moving, pinning and deleting a row. */
export function useRailRowActions({
  browsing,
  pages,
  windows,
  overrides,
  tree,
  projectActions,
  rail,
  context,
  navigate,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  tree: RailTree;
  projectActions: RailProjectActions;
  rail: RailContextValue;
  context: AppContextValue;
  navigate: NavigateFunction;
}) {
  const { appsSection, sidebarApps } = browsing;
  const { setArchivedSiteIds, sessionPendingDelete, refreshSessionPages } = pages;
  const { setGroupContinuations, setArchiveOverrides, deletedRootIds, announcePinResult } = windows;
  const {
    fillTargetsRef,
    setSitePinOverrides,
    setSiteMoveOverrides,
    siteArchivesInFlight,
    setArchiveTransitions,
    preserveArchiveWindow,
    archiving,
    focusRestoreOperation,
    listRef,
    pendingSessionFocus,
    setFocusRestoreRevision,
  } = overrides;
  const { workstreamRootsRef, archivedNodes, siteGroups, railSections } = tree;
  const { setCollapsedChannelSections } = projectActions;

  const onUpdateAttention = useCallback<UpdateAttentionFn>(
    async (session, update) => {
      try {
        const updated = await context.client.updateSessionAttention(rail.workspaceId, session.id, {
          ...update,
          expectedVersion: session.attentionVersion ?? 0,
        });
        // The open session has a separate detail/SSE projection from the rail
        // page. Reflect the mutation there immediately; waiting for a later
        // navigation or stream event left the action menu showing stale text.
        context.setSession((current) =>
          current?.id === updated.id
            ? {
                ...current,
                ...(updated.unread !== undefined ? { unread: updated.unread } : {}),
                ...(updated.activelyWorking !== undefined
                  ? { activelyWorking: updated.activelyWorking }
                  : {}),
                ...(updated.attentionVersion !== undefined
                  ? { attentionVersion: updated.attentionVersion }
                  : {}),
              }
            : current,
        );
        await refreshSessionPages(null, [session.id]);
      } catch (attentionError) {
        toast.error("Couldn't update the session status.", {
          description: userErrorText(attentionError),
        });
        await refreshSessionPages(null, [session.id]);
      }
    },
    [context, rail.workspaceId, refreshSessionPages],
  );
  const onArchive = useCallback<ArchiveFn>(
    async function archiveSession(session, archived, restoreFocusTo = "row") {
      // Archive belongs to a whole workstream: a spawned row archives its root,
      // exactly as archiving the root row would.
      if (session.parentSessionId !== null) {
        // The root may sit on a page this rail has not loaded (a pinned
        // spawned row, say): read it so the archive acts on the real root.
        const root: Session | null =
          workstreamRootsRef.current.get(session.rootSessionId) ??
          (await context.client
            .getSession(session.workspaceId, session.rootSessionId)
            .catch((): SessionDetails | null => null));
        if (!root || root.parentSessionId !== null) {
          toast.error(archived ? "Couldn't archive the workstream." : "Couldn't undo the archive.");
          return;
        }
        return await archiveSession(root, archived, restoreFocusTo);
      }
      const archiveWindowKeys = fillTargetsRef.current
        .filter((target) => target.visibleSessionIds.includes(session.id))
        .map((target) => target.key);
      if (archiving.current.has(session.id)) return;
      const acceptedTransition = context.captureWorkspaceInvocation(session.workspaceId);
      if (!acceptedTransition) return;
      const focusOperation = ++focusRestoreOperation.current;
      pendingSessionFocus.current = {
        sessionId: session.id,
        operation: focusOperation,
        target: restoreFocusTo,
        action: "archive",
        settled: false,
      };
      archiving.current.add(session.id);
      let settle = () => {};
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      if (archived) preserveArchiveWindow(session.id, true, archiveWindowKeys);
      setArchiveTransitions((current) => new Set(current).add(session.id));
      let archivedResult: Session | undefined;
      try {
        const updated = await requestSessionArchive(
          context,
          session,
          archived,
          sessionDisplayTitle(session),
          (next) => {
            const run = () => {
              if (!context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition)) return;
              void archiveSession({ ...session, archived: !next }, next);
            };
            // Undo is offered while the lists still refresh after the archive:
            // it runs once they have, instead of being dropped as a repeat.
            if (archiving.current.has(session.id)) void settled.then(run);
            else run();
          },
        );
        if (!updated) return;
        if (!context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition)) return;
        preserveArchiveWindow(session.id, archived, archiveWindowKeys);
        const completedGeneration = context.sessionChannelProjectionAuthority.beginRead();
        setArchiveOverrides((current) => {
          const next = new Map(current).set(updated.id, { session: updated, completedGeneration });
          if (next.size > 64) next.delete(next.keys().next().value!);
          return next;
        });
        context.setSession((current) =>
          current?.id === updated.id && current.workspaceId === updated.workspaceId
            ? applySessionArchiveProjection(current, updated)
            : current,
        );
        notifySessionListChanged({
          workspaceId: rail.workspaceId,
          sessionId: session.id,
          archived: updated.archived,
        });
        // Recent chats drop it now too, not on a later read.
        rememberChats(context.accessContext.subjectId, [updated]);
        archivedResult = updated;
        await refreshSessionPages(null, [session.id]);
      } catch (archiveError) {
        if (!context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition)) return;
        toast.error(archived ? "Couldn't archive the chat." : "Couldn't undo the archive.", {
          description: userErrorText(archiveError),
        });
        await refreshSessionPages(null, [session.id]);
      } finally {
        if (archived && !archivedResult) preserveArchiveWindow(session.id, false);
        archiving.current.delete(session.id);
        const pending = pendingSessionFocus.current;
        if (
          pending?.operation === focusOperation &&
          context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition)
        ) {
          pending.settled = true;
          setFocusRestoreRevision((current) => current + 1);
        }
        setArchiveTransitions((current) => {
          const next = new Set(current);
          next.delete(session.id);
          return next;
        });
        settle();
      }
    },
    [
      context,
      rail.workspaceId,
      refreshSessionPages,
      preserveArchiveWindow,
      workstreamRootsRef,
      fillTargetsRef,
      archiving,
      focusRestoreOperation,
      pendingSessionFocus,
      setArchiveTransitions,
      setArchiveOverrides,
      setFocusRestoreRevision,
    ],
  );
  // Site rows pin and archive for this person only, like sessions: a pin
  // moves the row to Pinned and archive only hides it from this sidebar.
  const sitePinOperation = useRef(0);
  const onPinSite = useCallback(
    async (origin: SessionSiteOrigin, nextPinned: boolean) => {
      const acceptedTransition = context.captureWorkspaceInvocation(rail.workspaceId);
      if (!acceptedTransition) return;
      const operation = ++sitePinOperation.current;
      const setOverride = (sitePinned: boolean, pinnedAt: string | null) =>
        setSitePinOverrides((current) => {
          const existing = current.get(origin.siteId);
          if (existing && existing.operation > operation) return current;
          return new Map(current).set(origin.siteId, {
            pinned: sitePinned,
            pinnedAt,
            operation,
          });
        });
      setOverride(nextPinned, nextPinned ? new Date().toISOString() : null);
      try {
        const updated = await context.client.updateSiteSidebarState(
          rail.workspaceId,
          origin.siteId,
          { pinned: nextPinned },
        );
        if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition)) return;
        setOverride(updated.pinned, updated.pinnedAt);
        await refreshSessionPages();
        if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition)) return;
        announcePinResult(`${nextPinned ? "Pinned" : "Unpinned"} ${origin.title}.`);
      } catch (pinError) {
        if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition)) return;
        toast.error(nextPinned ? "Couldn't pin the app." : "Couldn't unpin the app.", {
          description: userErrorText(pinError),
        });
      } finally {
        setSitePinOverrides((current) => {
          if (current.get(origin.siteId)?.operation !== operation) return current;
          const next = new Map(current);
          next.delete(origin.siteId);
          return next;
        });
      }
    },
    [announcePinResult, context, rail.workspaceId, refreshSessionPages, setSitePinOverrides],
  );
  const onArchiveSite = useCallback(
    async function archiveSite(origin: SessionSiteOrigin, archived: boolean) {
      const acceptedTransition = context.captureWorkspaceInvocation(rail.workspaceId);
      if (!acceptedTransition) return;
      // The row leaves the list: keep keyboard focus on the row after it,
      // whether the quick button, the context menu or the overflow menu ran it.
      const list = listRef.current;
      const rowLinks = list
        ? [...list.querySelectorAll<HTMLElement>("a[data-session-row], [data-site-row] > a")]
        : [];
      const inArchivedRow = (link: Element) =>
        link.closest("[data-site-row]")?.getAttribute("data-site-row") === origin.siteId;
      const rowIndex = rowLinks.findIndex(inArchivedRow);
      const nextFocus =
        archived && rowIndex >= 0
          ? (rowLinks.slice(rowIndex + 1).find((link) => !inArchivedRow(link)) ??
            rowLinks.slice(0, rowIndex).at(-1))
          : undefined;
      // Focus moves only if it was on the row or its menu, and is now lost.
      const focusWasOnRow =
        document.activeElement instanceof Element &&
        (inArchivedRow(document.activeElement) ||
          document.activeElement.closest('[role="menu"]') !== null);
      const setArchived = (hidden: boolean) =>
        setArchivedSiteIds((current) => {
          if (current.has(origin.siteId) === hidden) return current;
          const next = new Set(current);
          if (hidden) next.add(origin.siteId);
          else next.delete(origin.siteId);
          return next;
        });
      const inFlight = siteArchivesInFlight.current;
      inFlight.set(origin.siteId, (inFlight.get(origin.siteId) ?? 0) + 1);
      setArchived(archived);
      if (nextFocus && focusWasOnRow) {
        // A closing menu returns focus to its trigger first; wait for that.
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const active = document.activeElement;
            if (!active || active === document.body || !active.isConnected || inArchivedRow(active))
              nextFocus.focus();
          }),
        );
      }
      try {
        await context.client.updateSiteSidebarState(rail.workspaceId, origin.siteId, {
          archived,
        });
        if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition)) return;
        await refreshSessionPages();
        if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition)) return;
        toast.success(archived ? "App archived" : "App restored", {
          ...(archived
            ? {
                // The Site stays published; only this sidebar changes.
                description: "Hidden from your sidebar only.",
                duration: 8000,
                action: {
                  label: "Undo",
                  onClick: () => {
                    if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition))
                      return;
                    void archiveSite(origin, false);
                  },
                },
              }
            : {}),
        });
      } catch (archiveError) {
        if (!context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition)) return;
        setArchived(!archived);
        toast.error(archived ? "Couldn't archive the app." : "Couldn't restore the app.", {
          description: userErrorText(archiveError),
        });
      } finally {
        const remaining = (inFlight.get(origin.siteId) ?? 1) - 1;
        if (remaining > 0) inFlight.set(origin.siteId, remaining);
        else inFlight.delete(origin.siteId);
      }
    },
    [
      context,
      rail.workspaceId,
      refreshSessionPages,
      listRef,
      setArchivedSiteIds,
      siteArchivesInFlight,
    ],
  );
  // Moving a Site row is shared, like moving a chat: its conversations in that
  // project move with it, and the Site itself when the row is its own project's.
  const siteMoveOperation = useRef(0);
  const onMoveSite = useCallback(
    async (origin: SessionSiteOrigin, fromChannelId: string | null, channelId: string | null) => {
      if (fromChannelId === channelId) return;
      const acceptedTransition = context.captureWorkspaceInvocation(rail.workspaceId);
      if (!acceptedTransition) return;
      const operation = ++siteMoveOperation.current;
      const key = siteRowKey(origin.siteId, fromChannelId);
      setCollapsedChannelSections((current) => {
        const destinationKey = channelId ?? "default";
        if (!current.has(destinationKey)) return current;
        const next = new Set(current);
        next.delete(destinationKey);
        return next;
      });
      setSiteMoveOverrides((current) => new Map(current).set(key, { channelId, operation }));
      let moved = false;
      try {
        await context.client.updateSiteProject(rail.workspaceId, origin.siteId, {
          fromChannelId,
          channelId,
        });
        moved = true;
      } catch (moveError) {
        // Says why, for example that an Only me project takes only Only me Sites.
        if (context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition))
          toast.error("Couldn't move the app. Its previous project was restored.", {
            description: userErrorText(moveError),
          });
      }
      try {
        if (context.ownsWorkspaceInvocation(rail.workspaceId, acceptedTransition) && moved)
          await refreshSessionPages();
      } finally {
        setSiteMoveOverrides((current) => {
          if (current.get(key)?.operation !== operation) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }
    },
    [
      context,
      rail.workspaceId,
      refreshSessionPages,
      setCollapsedChannelSections,
      setSiteMoveOverrides,
    ],
  );
  const siteRowActions = useMemo<SiteRowActions | null>(
    () =>
      // An embed's older client may predate Site sidebar state.
      typeof context.client.updateSiteSidebarState === "function"
        ? {
            // With apps in a section of their own, pinning puts the app in the
            // person's sidebar above (Customize does the same), and unpinning
            // it there brings it back here.
            pin: (origin, nextPinned) => {
              if (nextPinned && appsSection && sidebarApps) {
                sidebarApps.add(origin.siteId);
                announcePinResult(`Pinned ${origin.title} to the sidebar.`);
                return;
              }
              void onPinSite(origin, nextPinned);
            },
            archive: (origin) => void onArchiveSite(origin, true),
            ...(typeof context.client.updateSiteProject === "function"
              ? {
                  move: (origin: SessionSiteOrigin, from: string | null, to: string | null) =>
                    void onMoveSite(origin, from, to),
                }
              : {}),
            // Pin already does "Add to sidebar" there.
            ...(sidebarApps && !appsSection ? { sidebar: sidebarApps } : {}),
          }
        : null,
    [
      announcePinResult,
      appsSection,
      context.client,
      onArchiveSite,
      onMoveSite,
      onPinSite,
      sidebarApps,
    ],
  );
  // The open Site's page offers the same Pin and Archive as its row.
  const pinnedSiteIds = useMemo(
    () =>
      new Set(
        (siteGroups ?? [])
          .filter((group) => "pinned" in group && group.pinned === true)
          .map((group) => group.siteId),
      ),
    [siteGroups],
  );
  useEffect(() => {
    if (!siteRowActions) return;
    return publishSiteSidebarBridge({
      workspaceId: rail.workspaceId,
      pinnedSiteIds,
      pin: siteRowActions.pin,
      archive: siteRowActions.archive,
    });
  }, [pinnedSiteIds, rail.workspaceId, siteRowActions]);
  const onDeleteSession = useCallback(async (): Promise<boolean> => {
    if (!sessionPendingDelete) return false;
    try {
      const result = await deleteStoppingIfRunning(
        context.client,
        rail.workspaceId,
        sessionPendingDelete.id,
      );
      deletedRootIds.current.add(sessionPendingDelete.id);
      setArchiveOverrides((current) => {
        if (!current.has(sessionPendingDelete.id)) return current;
        const next = new Map(current);
        next.delete(sessionPendingDelete.id);
        return next;
      });
      setGroupContinuations((current) => {
        let changed = false;
        const next = new Map(current);
        for (const [key, continuation] of current) {
          const removedIds = new Set(
            continuation.sessions
              .filter((session) => session.rootSessionId === sessionPendingDelete.id)
              .map((session) => session.id),
          );
          const retainedSessions = continuation.sessions.filter(
            (session) => !removedIds.has(session.id),
          );
          if (retainedSessions.length !== continuation.sessions.length) {
            next.set(key, {
              ...continuation,
              sessions: retainedSessions,
              authoritativeIds: new Set(
                [...continuation.authoritativeIds].filter((id) => !removedIds.has(id)),
              ),
              channelGenerations: new Map(
                [...continuation.channelGenerations].filter(([id]) => !removedIds.has(id)),
              ),
            });
            changed = true;
          }
        }
        return changed ? next : current;
      });
      const viewingDeletedTree = context.session?.rootSessionId === sessionPendingDelete.id;
      if (viewingDeletedTree) {
        context.resetSessionView();
        await navigate({
          to: "/workspaces/$workspaceId/sessions",
          params: { workspaceId: rail.workspaceId },
          replace: true,
        });
      }
      await refreshSessionPages();
      toast.success(
        result.deletedSessionCount === 1
          ? "Chat deleted"
          : `${result.deletedSessionCount} chats deleted`,
      );
      return true;
    } catch (deleteError) {
      toast.error("Couldn't delete the chat.", {
        description: userErrorText(deleteError),
      });
      return false;
    }
  }, [
    context,
    navigate,
    rail.workspaceId,
    refreshSessionPages,
    sessionPendingDelete,
    deletedRootIds,
    setArchiveOverrides,
    setGroupContinuations,
  ]);
  const nodesById = useMemo(() => {
    const result = new Map<string, SessionTreeNode>();
    const visit = (node: SessionTreeNode): void => {
      if (result.has(node.session.id)) return;
      result.set(node.session.id, node);
      for (const child of node.children) visit(child);
    };
    for (const node of railSections.complete.running) visit(node);
    for (const bucket of railSections.complete.grouped) {
      for (const node of bucket.sessions) visit(node);
    }
    for (const node of archivedNodes) visit(node);
    // Site rows are presentation-only; register them by key for disclosure.
    for (const node of [
      ...railSections.ordinary.running,
      ...railSections.ordinary.grouped.flatMap((bucket) => bucket.sessions),
    ]) {
      if (node.siteGroup && !result.has(node.session.id)) result.set(node.session.id, node);
    }
    return result;
  }, [archivedNodes, railSections.complete, railSections.ordinary]);

  return { onUpdateAttention, onArchive, siteRowActions, onDeleteSession, nodesById };
}

export type RailRowActions = ReturnType<typeof useRailRowActions>;

/**
 * Delete a chat, stopping it first when it is still running. The API refuses
 * to delete a chat with an active turn (409), so the person's "Delete" stops
 * the chat (terminal cancel) and retries until its turn has wound down. Every
 * other 409 (saved outputs or forks depend on it, background commands, a
 * sub-chat) is permanent: surface it as-is and never cancel the chat for it.
 */
async function deleteStoppingIfRunning(
  client: {
    deleteSession(workspaceId: string, sessionId: string): Promise<{ deletedSessionCount: number }>;
    cancelSession(
      workspaceId: string,
      sessionId: string,
      options: { reason?: string },
    ): Promise<unknown>;
  },
  workspaceId: string,
  sessionId: string,
): Promise<{ deletedSessionCount: number }> {
  try {
    return await client.deleteSession(workspaceId, sessionId);
  } catch (error) {
    if (!isStillRunningDeleteRefusal(error)) throw error;
  }
  await client.cancelSession(workspaceId, sessionId, { reason: "Deleted by user" });
  const deadline = Date.now() + 30_000;
  for (let delay = 500; ; delay = Math.min(delay * 2, 4_000)) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      return await client.deleteSession(workspaceId, sessionId);
    } catch (error) {
      if (!isStillRunningDeleteRefusal(error) || Date.now() > deadline) throw error;
    }
  }
}

/** Only "still running" (its own turn or an automation's open run, or a box still shutting down) is worth stopping the chat and retrying for. */
export function isStillRunningDeleteRefusal(error: unknown): boolean {
  if (!(error instanceof OpenGeniApiError) || error.status !== 409) return false;
  const code = error.details?.code;
  if (typeof code === "string") {
    return (
      code === "session_delete_active_sessions" ||
      code === "session_delete_unfinished_automation_run" ||
      code === "session_delete_live_sandboxes"
    );
  }
  // Servers before structured refusal codes: keep the old behaviour only for the running case.
  return /still running|still shutting down/i.test(error.message);
}
