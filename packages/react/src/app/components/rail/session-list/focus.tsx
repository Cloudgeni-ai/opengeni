import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "../../../lib/navigation";
import {
  consumeSessionRowRevealIntent,
  shouldMoveSessionRowFocus,
  shouldRecordSessionRowFocusIntent,
} from "../../../lib/session-focus";
import { sessionBrowseResultCount } from "../../../lib/sessions-group";
import type { RailContextValue } from "../rail-context";
import type { RailBrowsing } from "./browsing";
import { sessionRowRoots } from "./empty-states";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import type { RailPages } from "./pages";
import type { RailRows } from "./rows";
import type { RailTree } from "./tree";

/** Keyboard focus and scrolling to the open chat. */
export function useRailFocus({
  browsing,
  pages,
  windows,
  overrides,
  tree,
  rows,
  rail,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  tree: RailTree;
  rows: RailRows;
  rail: RailContextValue;
  activeSessionId: string | null;
}) {
  const { search, browseStatus, hierarchyMode } = browsing;
  const { rootPage, loading } = pages;
  const { setAnnouncement } = windows;
  const { rowRevealIntent, listRef, appsListRef, pendingSessionFocus } = overrides;
  const { browseControlsActive, browseSessions } = tree;
  const { flat } = rows;

  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);
  const rowFocusIntent = useRef<string | null>(null);
  const focusIndex = useMemo(() => {
    const preferredId = focusedSessionId ?? activeSessionId;
    const preferred = preferredId ? flat.findIndex((session) => session.id === preferredId) : -1;
    return preferred >= 0 ? preferred : flat.length > 0 ? 0 : -1;
  }, [activeSessionId, flat, focusedSessionId]);

  // Follow the active session only when the ROUTE changes. Polls, pagination,
  // pin reorder, and cross-device reconciliation also replace `flat`; those
  // refreshes must preserve a keyboard user's still-visible roving target
  // instead of stealing focus back to the route-active row.
  const previousActiveSessionId = useRef(activeSessionId);
  useEffect(() => {
    const routeChanged = previousActiveSessionId.current !== activeSessionId;
    previousActiveSessionId.current = activeSessionId;
    if (routeChanged) {
      rowRevealIntent.current = activeSessionId;
    }
    setFocusedSessionId((current) => {
      if (!routeChanged && current && flat.some((session) => session.id === current)) {
        return current;
      }
      if (activeSessionId && flat.some((session) => session.id === activeSessionId)) {
        return activeSessionId;
      }
      return flat[0]?.id ?? null;
    });
  }, [activeSessionId, flat, rowRevealIntent]);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (flat.length === 0) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (!target?.hasAttribute("data-session-focus")) {
        return;
      }
      let nextIndex: number | null = null;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        nextIndex = Math.min(flat.length - 1, focusIndex + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        nextIndex = Math.max(0, focusIndex - 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        nextIndex = 0;
      } else if (event.key === "End") {
        event.preventDefault();
        nextIndex = flat.length - 1;
      }
      const next = nextIndex === null ? null : flat[nextIndex];
      if (next && shouldRecordSessionRowFocusIntent(nextIndex, focusIndex)) {
        rowFocusIntent.current = next.id;
        setFocusedSessionId(next.id);
      } else {
        // A boundary key is a navigation no-op. Clear any older intent
        // synchronously so a later list refresh cannot steal focus from a row
        // action that the user focused after the no-op.
        rowFocusIntent.current = null;
      }
    },
    [flat, focusIndex],
  );

  // Consume an explicit reveal/focus intent once. Data churn can rerun this
  // effect, but with no intent it owns neither DOM focus nor rail scroll.
  // Layout timing makes real DOM focus part of the discrete keyboard commit;
  // a passive effect can leave Home/End visibly on the prior row for a frame.
  useLayoutEffect(() => {
    const roots = sessionRowRoots(listRef.current, appsListRef.current);
    if (focusIndex < 0 || roots.length === 0) {
      return;
    }
    const requestedFocusId = rowFocusIntent.current;
    const requestedRevealId = rowRevealIntent.current;
    const requestedSessionId = requestedFocusId ?? requestedRevealId;
    if (!requestedSessionId) {
      return;
    }
    const row = roots
      .flatMap((root) => [...root.querySelectorAll<HTMLElement>("[data-session-row]")])
      .find((candidate) => candidate.dataset.sessionRow === requestedSessionId);
    const root = row ? roots.find((candidate) => candidate.contains(row)) : undefined;
    if (!row || !root) {
      return;
    }
    // Arrow/Home/End navigation must move real DOM focus, not just paint a
    // visual highlight. A route/poll/pin reorder has no such intent and must
    // never steal focus from an actions trigger or another active control.
    if (requestedFocusId) {
      const renderedSessionId = flat[focusIndex]?.id ?? null;
      if (
        pendingSessionFocus.current ||
        !roots.some((candidate) => candidate.contains(document.activeElement)) ||
        !shouldMoveSessionRowFocus(requestedFocusId, renderedSessionId)
      ) {
        rowFocusIntent.current = null;
        return;
      }
      rowFocusIntent.current = null;
      row.scrollIntoView({ block: "nearest" });
      row.focus();
    } else {
      consumeSessionRowRevealIntent(root, rowRevealIntent);
    }
  }, [flat, focusIndex, listRef, appsListRef, rowRevealIntent, pendingSessionFocus]);

  useEffect(() => {
    if (loading || (!search && !browseControlsActive)) return;
    const count = sessionBrowseResultCount(browseSessions, hierarchyMode);
    setAnnouncement(`${count} matching session${count === 1 ? "" : "s"}.`);
  }, [browseControlsActive, browseSessions, hierarchyMode, loading, search, setAnnouncement]);

  const siteGroupsTruncatedNote =
    hierarchyMode && browseStatus !== "archived" && rootPage.siteGroupsTruncated ? (
      <p className="px-2 pb-2 text-[11px] text-og-fg-subtle" role="status">
        Some older apps aren&apos;t shown. Find them in{" "}
        <Link
          to="/workspaces/$workspaceId/artifacts"
          params={{ workspaceId: rail.workspaceId }}
          className="underline underline-offset-2 hover:text-og-fg"
        >
          Artifacts
        </Link>
        .
      </p>
    ) : null;
  // Apps in a section of their own: a peer of Sessions, below it, with the
  // same header. It shows only when it lists apps.
  const appsSectionId = useId();

  return { setFocusedSessionId, focusIndex, onKeyDown, siteGroupsTruncatedNote, appsSectionId };
}

export type RailFocus = ReturnType<typeof useRailFocus>;
