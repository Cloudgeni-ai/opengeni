// The session list — the rail's home. Uses workspace discovery for search and
// independently paged project folders for browsing, with pins above the tree.
// Supports ArrowUp/Down + Enter keyboard navigation. Each row is a status
// dot + single-line truncated title + relative time (visible at rest). The
// active session (from the URL) is highlighted with an accent bar.
import { useEffect, useRef, useState } from "react";
import { useOpenGeni } from "../../../session-context";
import { useAppContext } from "../../app-context";
import { useNavigate, useRouterState } from "../../lib/navigation";
import { railRouteSelection } from "../../lib/routes";
import { emptySessionListDirtyScopes } from "../../lib/session-list-dirty-scopes";
import type { RailSession as Session } from "../../lib/session-list-entry";
import { useUiEventTarget } from "../../lib/ui-events";
import { useRail } from "./rail-context";
import { useRailBranches } from "./session-list/branches";
import { useRailBrowsing } from "./session-list/browsing";
import { useGroupPagination, useViewportFill } from "./session-list/fill";
import { useRailFocus } from "./session-list/focus";
import { useGroupWindows } from "./session-list/group-windows";
import { useRailOverrides } from "./session-list/overrides";
import { useRailPages } from "./session-list/pages";
import { useRailProjectActions } from "./session-list/project-actions";
import { useRailRowActions } from "./session-list/row-actions";
import { useRailRows } from "./session-list/rows";
import { useRailSessions } from "./session-list/sessions";
import { useRailTree } from "./session-list/tree";
import { SessionListView } from "./session-list/view";

export { RailTrailingMetadata } from "./session-row-content";
export { CollapsedSessionsButton } from "./session-list/empty-states";
export { isOpenToSideClick, NewSessionLink } from "./session-list/open-to-side";
export { RowQuickActions } from "./session-list/row";
export { isStillRunningDeleteRefusal } from "./session-list/row-actions";

export function SessionList() {
  const windowEvents = useUiEventTarget("window");
  const rail = useRail();
  const context = useAppContext();
  const { workspaceSessionListEvent, workspaceControlEvent } = useOpenGeni();
  const listHintsAvailable =
    workspaceSessionListEvent?.workspaceId === rail.workspaceId &&
    workspaceSessionListEvent.available;
  const [dirtyScopes, setDirtyScopes] = useState(emptySessionListDirtyScopes);
  const knownListSessions = useRef<ReadonlyMap<string, Session>>(new Map());
  useEffect(() => setDirtyScopes(emptySessionListDirtyScopes()), [rail.workspaceId]);
  const sessionClient = context.client;
  const setContextSession = context.setSession;
  const navigate = useNavigate();
  const activeSessionId = useRouterState({
    select: (state): string | null => railRouteSelection(state.location).sessionId,
  });
  // The Site view marks its Site row, or the conversation open beside it.
  const activeSiteId = useRouterState({
    select: (state): string | null => railRouteSelection(state.location).siteId,
  });
  const [documentForeground, setDocumentForeground] = useState(() =>
    Boolean(document.visibilityState === "visible" && document.hasFocus()),
  );
  useEffect(() => {
    const reconcileDocumentForeground = () => {
      setDocumentForeground(document.visibilityState === "visible" && document.hasFocus());
    };
    window.addEventListener("focus", reconcileDocumentForeground);
    window.addEventListener("blur", reconcileDocumentForeground);
    document.addEventListener("visibilitychange", reconcileDocumentForeground);
    return () => {
      window.removeEventListener("focus", reconcileDocumentForeground);
      window.removeEventListener("blur", reconcileDocumentForeground);
      document.removeEventListener("visibilitychange", reconcileDocumentForeground);
    };
  }, []);
  const browsing = useRailBrowsing({ windowEvents, rail, context });
  const pages = useRailPages({
    browsing,
    rail,
    context,
    workspaceSessionListEvent,
    workspaceControlEvent,
    listHintsAvailable,
    setDirtyScopes,
    knownListSessions,
  });
  const windows = useGroupWindows({ browsing, pages, rail, context, activeSessionId });
  const overrides = useRailOverrides({
    browsing,
    pages,
    windows,
    rail,
    context,
    listHintsAvailable,
    dirtyScopes,
    setContextSession,
    activeSessionId,
  });
  const merged = useRailSessions({
    browsing,
    pages,
    windows,
    overrides,
    rail,
    context,
    activeSessionId,
    documentForeground,
  });
  const tree = useRailTree({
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
  });
  const projectActions = useRailProjectActions({ browsing, pages, overrides, tree, context });
  const rowActions = useRailRowActions({
    browsing,
    pages,
    windows,
    overrides,
    tree,
    projectActions,
    rail,
    context,
    navigate,
  });
  const branches = useRailBranches({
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
  });
  const rows = useRailRows({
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
  });
  const pagination = useGroupPagination({
    browsing,
    pages,
    windows,
    overrides,
    merged,
    tree,
    branches,
    rail,
    context,
    listHintsAvailable,
    dirtyScopes,
    documentForeground,
  });
  const fill = useViewportFill({
    browsing,
    pages,
    windows,
    overrides,
    tree,
    projectActions,
    pagination,
    rail,
    activeSessionId,
  });
  const focus = useRailFocus({
    browsing,
    pages,
    windows,
    overrides,
    tree,
    rows,
    rail,
    activeSessionId,
  });
  return (
    <SessionListView
      browsing={browsing}
      pages={pages}
      windows={windows}
      overrides={overrides}
      merged={merged}
      tree={tree}
      projectActions={projectActions}
      rowActions={rowActions}
      branches={branches}
      rows={rows}
      pagination={pagination}
      fill={fill}
      focus={focus}
      rail={rail}
      context={context}
      navigate={navigate}
      activeSessionId={activeSessionId}
    />
  );
}
