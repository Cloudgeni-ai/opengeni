import { archiveActionLabel, requestSessionArchive } from "../../lib/archive-session";
// The session list — the rail's home. Uses workspace discovery for search and
// independently paged project folders for browsing, with pins above the tree.
// Supports ArrowUp/Down + Enter keyboard navigation. Each row is a status
// dot + single-line truncated title + relative time (visible at rest). The
// active session (from the URL) is highlighted with an accent bar.
import { t } from "../../lib/console-text";
import { appViewerKey } from "../../lib/viewer-key";
import { useSessionListHintRefresh } from "../../lib/use-session-list-hint-refresh";
import { useSiteOpenedListener } from "../../lib/site-opened";
import { useSessionOpenPrefetch } from "../../lib/session-open-prefetch";
import { SessionShellSlotsContext } from "./session-shell-slots";
import { publishSiteSidebarBridge } from "../../lib/site-sidebar-bridge";
import { useOpenGeni } from "../../../session-context";
import { useChannels } from "../../../hooks/use-channels";
import { useSessionLineage } from "../../../hooks/use-session-lineage";
import { useWorkspaceSessions } from "../../../hooks/use-workspace-sessions";
import {
  emptySessionListDirtyScopes,
  invalidateSessionListScopes,
  sessionListGroupRevision,
} from "../../lib/session-list-dirty-scopes";
import { SiteOriginLink } from "../session/site-origin-link";
import { sessionSiteOrigin, type SessionSiteOrigin } from "../../lib/session-site-origin";
import {
  readSiteRowDragPayload,
  SITE_DRAG_TYPE,
  SiteRowActionsContext,
  SiteSessionGroupHeading,
  type SiteRowActions,
} from "./site-session-group-heading";
import {
  RAIL_ROW_OVERFLOW_TRIGGER_CLASS,
  RAIL_ROW_QUICK_ACTIONS_CLASS,
  RailRowQuickAction,
} from "./rail-row-quick-actions";
import { SessionBrowseOrderControls, type AppsPlacement } from "./session-browse-order-controls";
import {
  OpenGeniApiError,
  OpenGeniSessionListCursorError,
  type SessionListEntryResponse as SessionListResponse,
} from "@opengeni/sdk";
import { Link, useNavigate, useRouterState } from "../../lib/navigation";
import {
  ArchiveIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  ListFilterIcon,
  LockIcon,
  MailIcon,
  MailOpenIcon,
  MessagesSquareIcon,
  PencilIcon,
  UserRoundPenIcon,
  PinIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  UsersIcon,
  LinkIcon,
  ChevronsDownUpIcon,
  Columns2Icon,
} from "lucide-react";
import { ChatAvatar } from "../session/chat-avatar";
import { ProjectGlyph } from "./project-glyph";
import { ProjectProfileDialog } from "./project-profile";
import {
  SessionProfileEditorDialog,
  useCanEditSessionProfile,
} from "../session/session-profile-editor";
import { toast } from "../../lib/toast";
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type DragEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import { useRail } from "./rail-context";
import {
  ActiveWorkMark,
  RailTrailingMetadata,
  SessionRowContent,
  sessionRowAccessibleName,
} from "./session-row-content";
import { SessionRowHoverDetails } from "./session-row-hover-details";
export { RailTrailingMetadata } from "./session-row-content";
import { isPersonalWorkspace } from "../../lib/managed-self-context";
import { sessionHoverDescription, sessionHoverFacts } from "../../lib/session-hover-facts";
import { Button } from "../../../ui/button";
import { ConfirmDialog } from "../../../ui/confirm-dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "../../../ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheck,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../../../ui/hover-card";
import { ChannelCreateDialog, type ProjectAudience } from "./channel-create-dialog";
import { useCanLimitToMe } from "../../lib/use-can-limit-to-me";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../ui/tooltip";
import { useAppContext } from "../../app-context";
import {
  activeSessionContinuation,
  advanceSessionPageIdentity,
  applySessionArchiveProjection,
  compareSessionArchiveOrder,
  authoritativeSessionContinuationChannels,
  emptySessionContinuation,
  mergeSessionContinuation,
  projectSessionArchiveMembership,
  rebaseSessionContinuation,
  reconcileRetainedSessionContinuationChannel,
  sessionPageKey,
} from "../../lib/session-pagination";
import {
  sessionMatchesPaginationGroup,
  sessionPaginationGroupQuery,
  sessionPaginationProjectGroup,
  type SessionPaginationBrowseFilter,
  type SessionPaginationGroup,
} from "../../lib/session-group-pagination";
import {
  SESSION_GROUP_DISCLOSURE_SCAN_LIMIT,
  SESSION_GROUP_FOLDED_PAGE_SIZE,
  SESSION_GROUP_VISIBLE_STEP,
  planSessionGroupFill,
  sameSessionGroupFill,
  sessionGroupDisclosurePlan,
  sessionGroupRowCounter,
  sessionGroupWindowNodes,
  type SessionGroupFillCandidate,
} from "../../lib/session-group-window";
import {
  readSessionGroupWindows,
  sessionGroupWindowMemoryId,
  writeSessionGroupWindows,
} from "../../lib/session-group-window-memory";
import { pinLiveAnnouncement } from "../../lib/pin-live-announcement";
import { analyticsAction } from "../../../ui/analytics-actions";
import { countNeedsYou, filterNeedsYou } from "../../lib/needs-you";
import {
  SESSION_TITLE_MAX_LENGTH,
  sessionDisplayTitle,
  useInlineRename,
} from "../../lib/session-rename";
import {
  applySessionChannelMove,
  beginSessionChannelMove,
  commitSessionChannelMove,
  discardRejectedSessionChannelMove,
  readSessionChannelMovePoint,
  reconcileSessionChannelMovePointRead,
  reconcileSessionChannelMoves,
  rollbackSessionChannelMove,
  type SessionChannelMoveOverrides,
} from "../../lib/session-channel-move";
import {
  MAX_VISUAL_TREE_DEPTH,
  defaultExpandedAncestors,
  sessionAncestorPath,
  sessionStateLabel,
  sessionInputWait,
  visualTreeDepth,
} from "../../lib/session-rail";
import { useWaitingOnLabel } from "../../lib/waiting-on";
import { sessionAutomationWaitWords } from "../../../components/automations/automation-model";
import {
  cancelSessionRowRevealIntent,
  consumeSessionRowRevealIntent,
  requestSessionComposerFocus,
  sessionFocusAttribute,
  shouldRecordSessionRowFocusIntent,
  shouldMoveSessionRowFocus,
  shouldRestoreSessionFocus,
  createSessionFocusCompletion,
  type SessionFocusTarget,
} from "../../lib/session-focus";
import {
  applySessionChannelProjection,
  applySessionPinProjection,
  applySessionRailProjection,
  subscribeToSessionPinChanges,
} from "../../lib/session-pins";
import {
  applySessionAttentionProjections,
  localSessionDeliveryAttentionCounts,
  latestSessionAttentionProjection,
  notifySessionAttentionChanged,
  subscribeToLocalSessionDeliveryAttention,
  subscribeToSessionAttentionChanges,
  type SessionAttentionProjection,
} from "../../lib/session-attention";
import {
  buildPinnedRailSections,
  channelRailSections,
  groupSessionForestForBrowse,
  sortSessionForest,
  compareSessionBrowse,
  projectRailSessions,
  railSectionsFor,
  withoutSidebarApps,
  groupSessionsForRail,
  mergeSessionForRail,
  parseSiteRowKey,
  parseScheduledRunsBranchKey,
  compareScheduledRuns,
  scheduledRunsBranchKey,
  scheduledRunsOf,
  scheduledTaskIdOf,
  relativeTimeLabel,
  siteRowKey,
  sessionBrowseResultCount,
  selectedDescendantNode,
  siteRowConversationCount,
  sessionCreatorLabelMap,
  visibleForestRows,
  visibleTreeRows,
  expandedRowChildren,
  SCHEDULED_RUNS_STEP,
  summarizeRailNodes,
  summarizeRailRow,
  summarizeRailStatusCounts,
  sessionProjectTotals,
  type RailStatusCounts,
  SESSION_GROUP_LABELS,
  SESSION_GROUP_ORDER,
  type RailAggregateStatus,
  type SessionTreeNode,
  type SessionForest,
  type SessionRecencyGroup,
} from "../../lib/sessions-group";
import { railRouteSelection } from "../../lib/routes";
import {
  readSessionBrowsePreferences,
  DEFAULT_SESSION_BROWSE_PREFERENCES,
  sessionBrowsePreferencesCustomized,
  type SessionBrowsePreferences,
  sessionBrowsePreferenceStorageId,
  useCollapsedSessionSections,
  writeSessionBrowsePreferences,
} from "../../lib/session-browse-preferences";
import { creatorPageIdentity, railRowCreator } from "../../lib/creator-initials";
import {
  creatorNeedsLabel,
  useCreatorLabelResolver,
  useResolvedCreator,
} from "../../lib/creator-labels";
import { formatWaitingSince } from "../../lib/format";
import {
  sessionDescendantCountAria,
  sessionDescendantCountText,
} from "../../lib/session-tree-count";
import { requestCreateComposerFocus } from "../../lib/create-composer-focus";
import {
  notifySessionListChanged,
  subscribeToWorkspaceSessionListChanges,
} from "../../lib/session-list-invalidation";
import {
  authoritativeSessionBranchChannels,
  beginSessionBranchRequest,
  commitSessionBranchPage,
  readLoadedSessionBranchWindow,
  failSessionBranchRequest,
  sessionBranchNeedsHydration,
  sessionBranchSummaryKey,
  sessionBranchSummaryDecision,
  upsertSessionBranchChild,
  type SessionBranchPage,
} from "../../lib/session-branch-cache";
import { cn } from "../../lib/utils";
import type { Channel, Session as SessionDetails } from "../../types";
import type { SessionListPageOptions, UpdateChannelRequest } from "@opengeni/sdk";
import type { RailSession as Session } from "../../lib/session-list-entry";
import { useUiEventTarget } from "../../lib/ui-events";
import { useActionShortcut } from "../../lib/actions/actions-provider";
import { chordLabel, currentPlatform } from "../../lib/actions/chords";
import { useHeldModifier } from "../../lib/actions/held-modifier";
import { requestCommandMenu } from "../../lib/actions/events";
import {
  readChatDirectory,
  rememberChats,
  setSidebarOrder,
} from "../../lib/actions/chat-directory";
import { rememberSidebarSites } from "../../lib/actions/site-directory";
import { useChatOperations } from "../../lib/actions/chat-operations";
import { TooltipWithKeys } from "../command-menu/keycaps";
import { userErrorText } from "../../../ui/api-error";
import { formatAbsoluteTime } from "../../../ui/time-format";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import {
  SESSION_DRAG_TYPE,
  SESSION_WORKSPACE_DRAG_TYPE,
  useOpenToSideAction,
} from "../../lib/workbench";
import type { RailContextValue } from "./rail-context";
import type { AppContextValue } from "../../app-context";
import type { WorkspaceSessionListEvent } from "@opengeni/sdk";
import type { WorkspaceControlEvent } from "@opengeni/sdk";
import type { Dispatch } from "react";
import type { SetStateAction } from "react";
import type { SessionListDirtyScopes } from "../../lib/session-list-dirty-scopes";
import type { RefObject } from "react";
import type { RailSession } from "../../lib/session-list-entry";
import type { ChatSession } from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import type { NavigateFunction } from "../../lib/navigation";

/** True when the browser should own navigation (new tab / window / modified click). */
function isModifiedNavigationClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button">,
): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0;
}

/** "Open to the side" (⌥-click) for a chat, where the app can show two side by side. */
function useOpenToSide(session: Session): (() => void) | null {
  const action = useOpenToSideAction();
  const feature = useSessionUiFeature("workbench");
  const rail = useRail();
  // The chat already open on the page has nowhere else to go.
  const onPage = useRouterState({
    select: (state): boolean => railRouteSelection(state.location).sessionId === session.id,
  });
  if (!action?.available || !feature || rail.isMobile || session.archived || onPage) return null;
  return () => action.openToSide({ workspaceId: session.workspaceId, sessionId: session.id });
}

/** Whether a click on a chat row asks to open it to the side (⌥-click). */
export function isOpenToSideClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button">,
): boolean {
  return event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0;
}

const OPEN_TO_SIDE_KEYS = currentPlatform() === "mac" ? "⌥ Click" : "Alt+Click";

/**
 * Composer / sessions-index entry — real link so Cmd/Ctrl-click opens a new tab.
 * It takes anchor props and a ref, so a tooltip trigger or `Button asChild` can
 * wrap it.
 */
export const NewSessionLink = /* @__PURE__ */ forwardRef<
  HTMLAnchorElement,
  Omit<ComponentPropsWithoutRef<"a">, "href" | "children"> & {
    channelId?: string | null | undefined;
    children: ReactNode;
  }
>(function NewSessionLink({ channelId, children, onClick, ...anchor }, ref) {
  const windowEvents = useUiEventTarget("window");
  const newChatShortcut = useActionShortcut("chat.new");
  const rail = useRail();
  const context = useAppContext();
  return (
    <Link
      {...anchor}
      ref={ref}
      to="/workspaces/$workspaceId/sessions"
      params={{ workspaceId: rail.workspaceId }}
      search={channelId === undefined ? {} : { channelId: channelId ?? "default" }}
      aria-keyshortcuts={newChatShortcut?.ariaKeys}
      {...analyticsAction("new_session")}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        if (isModifiedNavigationClick(event)) return;
        context.resetSessionView();
        rail.setDrawerOpen(false);
        // Same-route Link may not remount the index or rerun search-keyed effects.
        queueMicrotask(() => requestCreateComposerFocus(windowEvents, channelId));
      }}
    >
      {children}
    </Link>
  );
});

type RenameFn = (
  workspaceId: string,
  sessionId: string,
  title: string,
) => Promise<SessionDetails | null>;
type PinFn = (
  session: Session,
  pinned: boolean,
  restoreFocusTo?: SessionFocusTarget,
) => Promise<Session | null>;
type MoveToChannelFn = (
  session: Session,
  channelId: string | null,
  restoreFocusTo?: SessionFocusTarget,
) => Promise<void>;
const PROJECT_DRAG_TYPE = "application/x-opengeni-project";
type UpdateAttentionFn = (
  session: Session,
  update: { unread?: boolean; activelyWorking?: boolean },
) => Promise<void>;
type ArchiveFn = (
  session: Session,
  archived: boolean,
  restoreFocusTo?: SessionFocusTarget,
) => Promise<void>;
type RequestDeleteFn = (session: Session) => void;
type PinOverride = { session: Session; operation: number };
type PendingSessionFocus = {
  sessionId: string;
  operation: number;
  target: SessionFocusTarget;
  action?: "archive" | undefined;
  settled: boolean;
};
type ChildPageState = SessionBranchPage<Session>;

const EMPTY_SESSION_IDS: ReadonlySet<string> = new Set();
const ARCHIVED_SESSION_GROUP: SessionPaginationGroup = {
  key: "archived",
  label: "Archived",
  kind: "archived",
};

function findSessionTreeNode(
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

/** An expanded group whose rows may fill spare height, and what its next page needs. */ type RailFillTarget =
  SessionGroupFillCandidate & {
    group: SessionPaginationGroup | null;
    loading: boolean;
    visibleSessionIds: string[];
  };

/** The search box, and how the list is grouped, sorted and filtered. */
function useRailBrowsing({
  windowEvents,
  rail,
  context,
}: {
  windowEvents: EventTarget;
  rail: RailContextValue;
  context: AppContextValue;
}) {
  // Poll so running sessions surface and move to the top without a manual
  // refresh; the previous index relied on a one-shot load.
  const [searchDraft, setSearchDraft] = useState("");
  const openSearchDialog = useCallback(() => requestCommandMenu(windowEvents), [windowEvents]);
  const searchShortcut = useActionShortcut("commandMenu.open");
  const [search, setSearch] = useState("");
  const browsePreferenceStorageId = useMemo(
    () => sessionBrowsePreferenceStorageId(context.accessContext.subjectId, rail.workspaceId),
    [context.accessContext.subjectId, rail.workspaceId],
  );
  const previousBrowsePreferenceStorageId = useRef(browsePreferenceStorageId);
  const [browsePreferences, setBrowsePreferences] = useState(() =>
    readSessionBrowsePreferences(browsePreferenceStorageId),
  );
  const {
    groupBy: browseGroupBy,
    sortBy: browseSortBy,
    status: browseStatusPreference,
    mineOnly,
    showEmptyGroups,
  } = browsePreferences;
  // Attention filtering belongs before pagination, including project windows.
  const needsYouOnly = browseStatusPreference === "needs-you";
  const browseStatus: "active" | "archived" | "all" = needsYouOnly
    ? "active"
    : browseStatusPreference;
  useEffect(() => {
    if (previousBrowsePreferenceStorageId.current === browsePreferenceStorageId) return;
    previousBrowsePreferenceStorageId.current = browsePreferenceStorageId;
    setBrowsePreferences(readSessionBrowsePreferences(browsePreferenceStorageId));
  }, [browsePreferenceStorageId]);
  const updateBrowsePreferences = useCallback(
    (patch: Partial<SessionBrowsePreferences>) => {
      setBrowsePreferences((current) => {
        const next = { ...current, ...patch };
        writeSessionBrowsePreferences(browsePreferenceStorageId, next);
        return next;
      });
    },
    [browsePreferenceStorageId],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchDraft.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [searchDraft]);
  // Search is the one intentionally flat projection: it can surface a match
  // from anywhere in a workstream. Sorting and filtering still operate on
  // root workstreams and preserve their expandable descendant hierarchy.
  const hierarchyMode = search.length === 0;
  // Apps as rows of their own (their chats under them), unless the person's
  // sidebar options list apps' chats as ordinary chats. Until that's known
  // the list waits, so it never draws app rows only to redraw without them.
  const shellSlots = useContext(SessionShellSlotsContext);
  // Where apps show: rows here, a section of their own below Sessions, or
  // hidden (their chats listed as ordinary chats). A surface without the
  // newer choice still says whether apps are rows.
  const appsPlacement: AppsPlacement | null =
    shellSlots.appsPlacement !== undefined
      ? shellSlots.appsPlacement
      : shellSlots.sessionsShowApps === null
        ? null
        : shellSlots.sessionsShowApps === false
          ? "hidden"
          : "sessions";
  const appRowsPending = appsPlacement === null;
  const appRows = appsPlacement !== "hidden";
  const appsSection = appsPlacement === "section";
  const sidebarApps = shellSlots.sidebarApps;
  const channelMode = browseGroupBy === "project";
  const clearBrowseControls = useCallback(() => {
    updateBrowsePreferences(DEFAULT_SESSION_BROWSE_PREFERENCES);
  }, [updateBrowsePreferences]);
  const updateSearchDraft = useCallback((value: string) => {
    setSearchDraft(value);
  }, []);

  return {
    openSearchDialog,
    searchShortcut,
    search,
    browsePreferenceStorageId,
    browsePreferences,
    browseGroupBy,
    browseSortBy,
    browseStatusPreference,
    mineOnly,
    showEmptyGroups,
    needsYouOnly,
    browseStatus,
    updateBrowsePreferences,
    hierarchyMode,
    shellSlots,
    appsPlacement,
    appRowsPending,
    appRows,
    appsSection,
    sidebarApps,
    channelMode,
    clearBrowseControls,
    updateSearchDraft,
  };
}

type RailBrowsing = ReturnType<typeof useRailBrowsing>;

/** The first page of chats, pinned chats and projects, with what refreshes them. */
function useRailPages({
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
  const rootPage = useWorkspaceSessions({
    projection: "summary",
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
  const globalPinPage = useWorkspaceSessions({
    projection: "summary",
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
  const refreshSessionPages = useCallback(
    async (sessionIds: string[] | null = null) => {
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
    [refresh, refreshGlobalPins, refreshChannels, setDirtyScopes, knownListSessions],
  );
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
    void refreshSessionPages(
      sessionIds === null
        ? null
        : [...sessionIds, ...siteSessionIds.filter((id) => knownListSessions.current.has(id))],
    );
  }, [workspaceSessionListEvent, rail.workspaceId, refreshSessionPages, knownListSessions]);
  useEffect(() => {
    if (workspaceControlEvent) void refreshSessionPages();
  }, [workspaceControlEvent, refreshSessionPages]);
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

type RailPages = ReturnType<typeof useRailPages>;

/** How many rows each group shows and the extra pages loaded for it. */
function useGroupWindows({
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

type GroupWindows = ReturnType<typeof useGroupWindows>;

/** Changes shown at once, before the server's list confirms them. */
function useRailOverrides({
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
        void refreshSessionPages();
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

type RailOverrides = ReturnType<typeof useRailOverrides>;

/** One list of chats from every page and change, with the newest state of each. */
function useRailSessions({
  browsing,
  pages,
  windows,
  overrides,
  rail,
  context,
  activeSessionId,
  documentForeground,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  rail: RailContextValue;
  context: AppContextValue;
  activeSessionId: string | null;
  documentForeground: boolean;
}) {
  const { browseStatus, hierarchyMode } = browsing;
  const {
    sessions,
    rootReadRevision,
    rootReadGeneration,
    globalPinned,
    globalPinsReadGeneration,
    pinned,
  } = pages;
  const {
    pageGeneration,
    setGroupContinuations,
    archiveMembershipEvidence,
    archiveReadEvidence,
    extraSessions,
    authoritativeExtraSessionEvidence,
  } = windows;
  const {
    childPages,
    pinOverrides,
    channelMoveOverrides,
    acceptedChannelReadRevision,
    attentionOverrides,
    rootChannelProjectionOwner,
    continuationChannelProjectionOwner,
    branchChannelProjectionOwner,
    pinsChannelProjectionOwner,
    lineageChannelProjectionOwner,
    moveChannelProjectionOwner,
    activeLineage,
    lineageChannelAuthoritySessions,
    loadedChildren,
  } = overrides;

  const loadedChildChannelEvidence = useMemo(
    () => [...childPages.values()].flatMap(authoritativeSessionBranchChannels),
    [childPages],
  );
  const pinnedChannelReadGeneration = hierarchyMode ? globalPinsReadGeneration : rootReadGeneration;
  const currentListChannelEvidence = useMemo(() => {
    void acceptedChannelReadRevision;
    const evidence = new Map<string, readonly [session: Session, readGeneration: number]>();
    const add = (candidates: readonly Session[], readGeneration: number) => {
      for (const session of candidates) {
        const current = evidence.get(session.id);
        if (!current || readGeneration >= current[1]) {
          evidence.set(session.id, [session, readGeneration]);
        }
      }
    };
    for (const [session, readGeneration] of authoritativeExtraSessionEvidence) {
      add([session], readGeneration);
    }
    add(sessions, rootReadGeneration);
    add(pinned, pinnedChannelReadGeneration);
    for (const [session, readGeneration] of loadedChildChannelEvidence) {
      add([session], readGeneration);
    }
    return evidence;
  }, [
    acceptedChannelReadRevision,
    authoritativeExtraSessionEvidence,
    loadedChildChannelEvidence,
    pinned,
    pinnedChannelReadGeneration,
    rootReadGeneration,
    sessions,
  ]);
  const listedSessions = useMemo(() => {
    const source = new Map<string, Session>();
    for (const session of [...extraSessions, ...sessions, ...loadedChildren, ...pinned]) {
      const current = source.get(session.id);
      source.set(session.id, current ? mergeSessionForRail(current, session) : session);
    }
    return [...source.values()].map((session) => {
      const evidence = currentListChannelEvidence.get(session.id);
      const projected =
        evidence && (session.channelId ?? null) !== (evidence[0].channelId ?? null)
          ? { ...session, channelId: evidence[0].channelId ?? null }
          : session;
      return context.sessionChannelProjectionAuthority.project(projected, evidence?.[1] ?? 0);
    });
  }, [
    context.sessionChannelProjectionAuthority,
    currentListChannelEvidence,
    extraSessions,
    loadedChildren,
    pinned,
    sessions,
  ]);
  const rootChannelAuthoritySessions = useMemo(() => sessions, [sessions]);
  const channelAuthoritySessions = useMemo(() => {
    return [...currentListChannelEvidence.values()].map(([session, readGeneration]) =>
      context.sessionChannelProjectionAuthority.project(session, readGeneration),
    );
  }, [context.sessionChannelProjectionAuthority, currentListChannelEvidence]);
  const channelAuthorityById = useMemo(
    () => new Map(channelAuthoritySessions.map((session) => [session.id, session])),
    [channelAuthoritySessions],
  );
  useEffect(() => {
    setGroupContinuations((current) => {
      let changed = false;
      const next = new Map(current);
      for (const [key, continuation] of current) {
        const reconciled = reconcileRetainedSessionContinuationChannel(
          continuation,
          pageGeneration,
          rootReadRevision,
          context.session,
          rootReadGeneration,
        );
        if (reconciled !== continuation) {
          next.set(key, reconciled);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [
    context.session,
    pageGeneration,
    rootReadGeneration,
    rootReadRevision,
    setGroupContinuations,
  ]);
  useLayoutEffect(() => {
    const owner = rootChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      rootChannelAuthoritySessions,
      0,
      rootReadGeneration,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    context.sessionChannelProjectionAuthority,
    rootChannelAuthoritySessions,
    rootReadGeneration,
    rootChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = continuationChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replaceOwner(
      owner,
      authoritativeExtraSessionEvidence,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    authoritativeExtraSessionEvidence,
    context.sessionChannelProjectionAuthority,
    continuationChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = branchChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replaceOwner(owner, loadedChildChannelEvidence);
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    context.sessionChannelProjectionAuthority,
    loadedChildChannelEvidence,
    branchChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = pinsChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      hierarchyMode ? globalPinned : [],
      0,
      globalPinsReadGeneration,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    context.sessionChannelProjectionAuthority,
    globalPinned,
    globalPinsReadGeneration,
    hierarchyMode,
    pinsChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = lineageChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      hierarchyMode ? lineageChannelAuthoritySessions : [],
      0,
      activeLineage.readGeneration,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    activeLineage.readGeneration,
    context.sessionChannelProjectionAuthority,
    hierarchyMode,
    lineageChannelAuthoritySessions,
    lineageChannelProjectionOwner,
  ]);
  useLayoutEffect(() => {
    const owner = moveChannelProjectionOwner.current;
    context.sessionChannelProjectionAuthority.replace(
      owner,
      [...channelMoveOverrides].map(([id, override]) => ({
        id,
        workspaceId: rail.workspaceId,
        channelId: override.channelId,
      })),
      1,
    );
    return () => context.sessionChannelProjectionAuthority.clear(owner);
  }, [
    channelMoveOverrides,
    context.sessionChannelProjectionAuthority,
    rail.workspaceId,
    moveChannelProjectionOwner,
  ]);
  const serverSessions = useMemo(() => {
    const source = new Map(listedSessions.map((session) => [session.id, session]));
    // Search is intentionally flat. Normal navigation starts with real roots,
    // then adds only explicitly loaded child pages and the active session's
    // lineage. A child can therefore never become a fake root merely because
    // its parent fell outside a global recency page.
    // List/page projections own personal pin revisions and server treeStats.
    // Insert those first, with the current pinned section last so an older
    // ordinary continuation cannot overwrite a newer pin projection.
    // Route/lineage projections own lifecycle and content. Project their
    // channel through persistent authority first, then merge list-owned fields
    // rather than replacing either domain wholesale; in particular, a stale
    // route object must not resurrect a cross-device pin or project move.
    const lineageSessions = hierarchyMode
      ? [...(activeLineage.lineage?.ancestors ?? []), ...(context.session ? [context.session] : [])]
      : [];
    for (const session of lineageSessions) {
      const lineageProjected = context.sessionChannelProjectionAuthority.project(
        session,
        activeLineage.readGeneration,
      );
      const projected = source.get(session.id);
      const authoritative = channelAuthorityById.get(session.id);
      const channelOwned =
        authoritative !== undefined &&
        context.sessionChannelProjectionAuthority.owns(authoritative) &&
        (authoritative.channelId ?? null) === (projected?.channelId ?? null);
      source.set(
        session.id,
        projected
          ? applySessionRailProjection(lineageProjected, projected, { channelOwned })
          : lineageProjected,
      );
    }
    return [...source.values()];
  }, [
    activeLineage.lineage?.ancestors,
    activeLineage.readGeneration,
    channelAuthorityById,
    context.sessionChannelProjectionAuthority,
    context.session,
    hierarchyMode,
    listedSessions,
  ]);
  const allSessions = useMemo(() => {
    const source = new Map(serverSessions.map((session) => [session.id, session]));
    for (const [id, override] of pinOverrides) {
      const current = source.get(id);
      source.set(
        id,
        current
          ? (applySessionPinProjection(current, override.session) ?? current)
          : override.session,
      );
    }
    for (const [id, override] of channelMoveOverrides) {
      const current = source.get(id);
      if (current) source.set(id, applySessionChannelMove(current, override));
    }
    const archiveProjected = projectSessionArchiveMembership(
      [...source.values()],
      archiveMembershipEvidence,
      browseStatus === "all" ? "all" : browseStatus === "archived",
      rail.workspaceId,
      { flat: !hierarchyMode, ...archiveReadEvidence },
    );
    const projectedAttention = new Map(attentionOverrides);
    const active = activeSessionId
      ? archiveProjected.find((session) => session.id === activeSessionId)
      : null;
    if (documentForeground && active?.unread && active.workspaceId === rail.workspaceId) {
      const foregroundProjection: SessionAttentionProjection = {
        id: active.id,
        workspaceId: active.workspaceId,
        unread: false,
        ...(active.attentionVersion !== undefined
          ? { attentionVersion: active.attentionVersion }
          : {}),
        lastSequence: active.lastSequence,
      };
      projectedAttention.set(
        active.id,
        latestSessionAttentionProjection(projectedAttention.get(active.id), foregroundProjection),
      );
    }
    return applySessionAttentionProjections(archiveProjected, projectedAttention);
  }, [
    activeSessionId,
    archiveMembershipEvidence,
    archiveReadEvidence,
    attentionOverrides,
    hierarchyMode,
    channelMoveOverrides,
    documentForeground,
    pinOverrides,
    rail.workspaceId,
    serverSessions,
    browseStatus,
  ]);

  return { channelAuthoritySessions, serverSessions, allSessions };
}

type RailSessions = ReturnType<typeof useRailSessions>;

/** Chats arranged into pinned rows, apps, projects and date groups. */
function useRailTree({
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

type RailTree = ReturnType<typeof useRailTree>;

/** Creating, changing, sharing and ordering projects. */
function useRailProjectActions({
  browsing,
  pages,
  overrides,
  tree,
  context,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  overrides: RailOverrides;
  tree: RailTree;
  context: AppContextValue;
}) {
  const { browsePreferenceStorageId } = browsing;
  const {
    channels,
    requestCreateChannel,
    updateProject,
    removeProject,
    reorderProjects,
    setChannelDialogOpen,
    channelNameDraft,
    setChannelNameDraft,
    channelAudienceDraft,
    setChannelAudienceDraft,
    canMakeOnlyMeProject,
    projectPendingDelete,
    projectPendingShare,
    refreshSessionPages,
  } = pages;
  const {
    setChannelMoveOverrides,
    moveRequestOwner,
    focusRestoreOperation,
    pendingSessionFocus,
    setFocusRestoreRevision,
  } = overrides;
  const { verifySessionChannelMove } = tree;

  // Sections open by default. The ones this person collapsed are remembered
  // per workspace on this device, so they stay collapsed after a reload while
  // new or newly loaded sections still open.
  const [collapsedChannelSections, setCollapsedChannelSections] =
    useCollapsedSessionSections(browsePreferenceStorageId);
  const toggleChannelSection = useCallback(
    (sectionKey: string) => {
      setCollapsedChannelSections((current) => {
        const next = new Set(current);
        if (next.has(sectionKey)) next.delete(sectionKey);
        else next.add(sectionKey);
        return next;
      });
    },
    [setCollapsedChannelSections],
  );
  const submitCreateChannel = useCallback(async () => {
    const name = channelNameDraft.trim();
    if (!name) return;
    const created = await requestCreateChannel({
      name,
      ...(canMakeOnlyMeProject ? { visibility: channelAudienceDraft } : {}),
    });
    if (created) {
      setChannelDialogOpen(false);
      setChannelNameDraft("");
      setChannelAudienceDraft("workspace");
    } else {
      toast.error("Couldn't create the project. The name may already be in use.");
    }
  }, [
    canMakeOnlyMeProject,
    channelAudienceDraft,
    channelNameDraft,
    requestCreateChannel,
    setChannelDialogOpen,
    setChannelNameDraft,
    setChannelAudienceDraft,
  ]);
  const onMoveToChannel = useCallback(
    async (
      session: Session,
      channelId: string | null,
      restoreFocusTo: SessionFocusTarget = "row",
    ) => {
      if (session.channelId === channelId) return;
      const acceptedTransition = context.captureWorkspaceInvocation(session.workspaceId);
      if (!acceptedTransition) return;
      const moveRequest = context.sessionChannelProjectionAuthority.beginMove(
        moveRequestOwner.current,
        session,
      );
      if (!moveRequest) return;
      const operation = moveRequest.operation;
      const focusOperation = ++focusRestoreOperation.current;
      pendingSessionFocus.current = {
        sessionId: session.id,
        operation: focusOperation,
        target: restoreFocusTo,
        settled: false,
      };
      setCollapsedChannelSections((current) => {
        const destinationKey = channelId ?? "default";
        if (!current.has(destinationKey)) return current;
        const next = new Set(current);
        next.delete(destinationKey);
        return next;
      });
      setChannelMoveOverrides((current) =>
        beginSessionChannelMove(current, session.id, channelId, operation),
      );
      try {
        let moved: Session | null = null;
        try {
          moved = await context.client.updateSessionChannel(session.workspaceId, session.id, {
            channelId,
          });
        } catch {
          // Preserve the existing optimistic rollback UX, while keeping the
          // raw successful response available after this component unmounts.
        }
        if (
          !context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition) ||
          !context.sessionChannelProjectionAuthority.ownsMove(moveRequestOwner.current, moveRequest)
        ) {
          return;
        }
        if (moved) {
          // The successful write response is exact evidence. Settlement
          // fences reads that started before it returned, while a completed
          // newer read requires the post-response point verification below.
          const disposition = context.sessionChannelProjectionAuthority.recordMove(
            moveRequestOwner.current,
            moveRequest,
            moved,
          );
          if (disposition === "rejected") {
            setChannelMoveOverrides((current) =>
              discardRejectedSessionChannelMove(current, session.id, operation),
            );
            return;
          }
          setChannelMoveOverrides((current) =>
            commitSessionChannelMove(current, session.id, moved.channelId ?? null, operation),
          );
          context.setSession((current) =>
            current?.id === moved.id && current.workspaceId === moved.workspaceId
              ? { ...current, channelId: moved.channelId ?? null }
              : current,
          );
          // Always start and await an exact read after the successful response
          // settles. It distinguishes the committed B from a genuinely newer
          // C; if it fails, the persistent move token and settlement fence keep
          // B visible through rail remounts and late overlapping reads.
          await verifySessionChannelMove(session.id, operation);
        } else {
          setChannelMoveOverrides((current) =>
            rollbackSessionChannelMove(current, session.id, operation),
          );
          // Rows don't carry a chat's audience, so name the likely reason here.
          const onlyMeTarget =
            channels.find((project) => project.id === channelId)?.visibility === "private";
          toast.error(
            "Couldn't move the workstream. Its previous project was restored.",
            onlyMeTarget
              ? { description: "An Only me project holds only your own Only me chats." }
              : undefined,
          );
        }
        await refreshSessionPages();
      } finally {
        context.sessionChannelProjectionAuthority.finishMove(moveRequestOwner.current, moveRequest);
        const pending = pendingSessionFocus.current;
        if (pending?.sessionId === session.id && pending.operation === focusOperation) {
          pending.settled = true;
          setFocusRestoreRevision((current) => current + 1);
        }
      }
    },
    [
      channels,
      context,
      refreshSessionPages,
      setCollapsedChannelSections,
      verifySessionChannelMove,
      moveRequestOwner,
      focusRestoreOperation,
      pendingSessionFocus,
      setChannelMoveOverrides,
      setFocusRestoreRevision,
    ],
  );
  const saveProjectProfile = useCallback(
    async (project: Channel, change: UpdateChannelRequest): Promise<boolean> => {
      const updated = await updateProject(project.id, change);
      if (!updated) {
        toast.error(
          change.name !== undefined
            ? "Couldn't save the project. The name may already be in use."
            : "Couldn't save the project.",
        );
      }
      return updated !== null;
    },
    [updateProject],
  );
  const onToggleProjectPin = useCallback(
    async (project: Channel) => {
      const updated = await updateProject(project.id, { pinned: !project.pinned });
      if (!updated) toast.error("Couldn't update the project pin.");
    },
    [updateProject],
  );
  const onDeleteProject = useCallback(async (): Promise<boolean> => {
    if (!projectPendingDelete) return false;
    const deleted = await removeProject(projectPendingDelete.id);
    if (!deleted) {
      toast.error("Couldn't delete the project.");
      return false;
    }
    await refreshSessionPages();
    return true;
  }, [projectPendingDelete, refreshSessionPages, removeProject]);
  const onShareProject = useCallback(async (): Promise<boolean> => {
    if (!projectPendingShare) return false;
    const shared = await updateProject(projectPendingShare.id, { visibility: "workspace" });
    if (!shared) {
      toast.error(
        "Couldn't share the project. A shared project may already use this name; rename it and try again.",
      );
      return false;
    }
    return true;
  }, [projectPendingShare, updateProject]);
  const onReorderProjects = useCallback(
    async (sourceProjectId: string, targetProjectId: string) => {
      if (sourceProjectId === targetProjectId) return;
      const sourceIndex = channels.findIndex((project) => project.id === sourceProjectId);
      const sourceProject = channels[sourceIndex];
      const targetProject = channels.find((project) => project.id === targetProjectId);
      if (!sourceProject || !targetProject) return;
      if (sourceProject.pinned !== targetProject.pinned) {
        toast.error(
          "Pinned projects stay at the top. Pin or unpin it before moving it between groups.",
        );
        return;
      }
      const ordered = [...channels];
      const [moved] = ordered.splice(sourceIndex, 1);
      if (!moved) return;
      // Dropping on a project always places the dragged project immediately
      // before it, regardless of whether the source began above or below.
      ordered.splice(
        ordered.findIndex((project) => project.id === targetProjectId),
        0,
        moved,
      );
      const result = await reorderProjects(ordered.map((project) => project.id));
      if (!result) toast.error("Couldn't save the project order. Try again.");
    },
    [channels, reorderProjects],
  );

  return {
    collapsedChannelSections,
    setCollapsedChannelSections,
    toggleChannelSection,
    submitCreateChannel,
    onMoveToChannel,
    saveProjectProfile,
    onToggleProjectPin,
    onDeleteProject,
    onShareProject,
    onReorderProjects,
  };
}

type RailProjectActions = ReturnType<typeof useRailProjectActions>;

/** Archiving, moving, pinning and deleting a row. */
function useRailRowActions({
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
        await refreshSessionPages();
      } catch (attentionError) {
        toast.error("Couldn't update the session status.", {
          description: userErrorText(attentionError),
        });
        await refreshSessionPages();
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
            if (!context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition)) return;
            void archiveSession({ ...session, archived: !next }, next);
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
        await refreshSessionPages();
      } catch (archiveError) {
        if (!context.ownsWorkspaceInvocation(session.workspaceId, acceptedTransition)) return;
        toast.error(archived ? "Couldn't archive the chat." : "Couldn't undo the archive.", {
          description: userErrorText(archiveError),
        });
        await refreshSessionPages();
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

type RailRowActions = ReturnType<typeof useRailRowActions>;

/** Which chats are open in the tree, and loading what is under them. */
function useRailBranches({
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

type RailBranches = ReturnType<typeof useRailBranches>;

/** The rows in the order they appear, and pinning them. */
function useRailRows({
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
        await refreshSessionPages();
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

type RailRows = ReturnType<typeof useRailRows>;

/** Loading more of a group and what its "show more" row says. */
function useGroupPagination({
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
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  merged: RailSessions;
  tree: RailTree;
  branches: RailBranches;
  rail: RailContextValue;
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
  const groupReadRevision = (group: SessionPaginationGroup) =>
    listHintsAvailable
      ? `hint:${sessionListGroupRevision(dirtyScopes, group)}`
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
        groupRefreshing.current.delete(group.key);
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
        const page = await context.client.listSessionSummaryPage(rail.workspaceId, {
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
            if (!requestIsCurrent()) return states;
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
          rows:
            !rebased && previousWindow?.generation === requestGeneration
              ? previousWindow.rows + receivedRowCount
              : Math.max(pageSize, receivedRowCount),
        });
        setGroupContinuations((states) => {
          if (!requestIsCurrent()) return states;
          const latest = activeSessionContinuation(
            states.get(group.key) ?? emptySessionContinuation(requestGeneration),
            requestGeneration,
          );
          let next = latest;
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
      context.client,
      context.sessionChannelProjectionAuthority,
      hierarchyMode,
      pageGeneration,
      paginationBrowseFilter,
      needsYouOnly,
      mineOnly,
      rail.workspaceId,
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

type GroupPagination = ReturnType<typeof useGroupPagination>;

/** Loading enough rows to fill the visible list. */
function useViewportFill({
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

type ViewportFill = ReturnType<typeof useViewportFill>;

/** Keyboard focus and scrolling to the open chat. */
function useRailFocus({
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

type RailFocus = ReturnType<typeof useRailFocus>;

/** The list itself. */
function SessionListView({
  browsing,
  pages,
  windows,
  overrides,
  merged,
  tree,
  projectActions,
  rowActions,
  branches,
  rows,
  pagination,
  fill,
  focus,
  rail,
  context,
  navigate,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  merged: RailSessions;
  tree: RailTree;
  projectActions: RailProjectActions;
  rowActions: RailRowActions;
  branches: RailBranches;
  rows: RailRows;
  pagination: GroupPagination;
  fill: ViewportFill;
  focus: RailFocus;
  rail: RailContextValue;
  context: AppContextValue;
  navigate: NavigateFunction;
  activeSessionId: string | null;
}) {
  const {
    openSearchDialog,
    searchShortcut,
    search,
    browseGroupBy,
    browseSortBy,
    browseStatusPreference,
    mineOnly,
    showEmptyGroups,
    needsYouOnly,
    browseStatus,
    updateBrowsePreferences,
    hierarchyMode,
    shellSlots,
    appsPlacement,
    appRowsPending,
    appsSection,
    channelMode,
    clearBrowseControls,
    updateSearchDraft,
  } = browsing;
  const {
    channelsQuery,
    channels,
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
    nextCursor,
    loading,
    error,
    refresh,
    pinnedTruncated,
  } = pages;
  const { pageGeneration, visibleNodesForGroup, setArchiveFolder, archiveExpanded, announcement } =
    windows;
  const { rowRevealIntent, childPages, localDeliveryAttention, listRef, appsListRef } = overrides;
  const { allSessions } = merged;
  const {
    workstreamRoots,
    browseControlsActive,
    needsYouCount,
    projectTotals,
    browseSessions,
    archivedNodes,
    forest,
    visibleForest,
    pinnedNodes,
    setAppsShowAll,
    appsSectionNodes,
  } = tree;
  const {
    collapsedChannelSections,
    toggleChannelSection,
    submitCreateChannel,
    onMoveToChannel,
    saveProjectProfile,
    onToggleProjectPin,
    onDeleteProject,
    onShareProject,
    onReorderProjects,
  } = projectActions;
  const { onUpdateAttention, onArchive, siteRowActions, onDeleteSession } = rowActions;
  const { scheduledRunsReveal, expanded, loadChildPage, toggleExpand } = branches;
  const { flat, pinnedJumpNumbers, pinnedParentTitles, onPin } = rows;
  const {
    paginationForGroup,
    paginationGroupForBucket,
    matchingResultsPagination,
    renderedChannelSections,
  } = pagination;
  const {
    renderedGroupedBuckets,
    ungroupedBucket,
    ungroupedPagination,
    ungroupedShowLess,
    appsSectionShown,
    workspacePagination,
    activePagination,
    creatorDiscoveryPagination,
  } = fill;
  const { setFocusedSessionId, focusIndex, onKeyDown, siteGroupsTruncatedNote, appsSectionId } =
    focus;

  const appsGroupProps = {
    localDeliveryAttention,
    flat,
    activeSessionId,
    focusIndex,
    onFocusSession: setFocusedSessionId,
    expanded,
    onToggleExpand: toggleExpand,
    childPages,
    onLoadMoreChildren: loadChildPage,
    onRename: context.updateSessionTitle,
    onPin,
    channels,
    onMoveToChannel,
    onUpdateAttention,
    onArchive,
    onRequestDelete: setSessionPendingDelete,
  };
  // Show less is in the Apps title's context menu, so the section keeps one
  // visible control.
  const appsShowLess = appsSectionNodes?.collapsible ? () => setAppsShowAll(false) : undefined;
  const appsSectionView =
    appsSectionShown && appsSectionNodes ? (
      <section
        aria-labelledby={`${appsSectionId}-title`}
        data-sessions-apps-section
        className="min-w-0 shrink-0"
      >
        <div className="mb-1 flex min-w-0 items-center gap-1 pl-[18px] pr-3 pt-1">
          <ShowLessContextMenu onShowLess={appsShowLess}>
            <span
              id={`${appsSectionId}-title`}
              // Reachable by Tab only while its menu has something to offer.
              tabIndex={appsShowLess ? 0 : -1}
              className="min-w-0 flex-1 truncate text-sm font-normal text-og-fg-label"
            >
              Apps
            </span>
          </ShowLessContextMenu>
        </div>
        <div ref={appsListRef} onKeyDown={onKeyDown} className="min-w-0 pl-2 pr-3">
          <SessionGroup
            label="Apps"
            hideHeading
            sectionId="apps"
            nodes={appsSectionNodes.shown}
            {...appsGroupProps}
          />
          {appsSectionNodes.more ? (
            <div className="px-2 text-center">
              <button
                type="button"
                aria-expanded={false}
                aria-label={`Show ${appsSectionNodes.hidden} more apps`}
                onClick={() => setAppsShowAll(true)}
                className="min-h-8 rounded-og-md px-2 text-xs font-normal text-og-fg-muted hover:bg-og-hover hover:text-og-fg pointer-coarse:min-h-11"
              >
                {`Show ${appsSectionNodes.hidden} more`}
              </button>
            </div>
          ) : null}
          {siteGroupsTruncatedNote}
        </div>
      </section>
    ) : null;

  return (
    <SiteRowActionsContext.Provider value={siteRowActions}>
      <WorkstreamRowContexts roots={workstreamRoots} runsReveal={scheduledRunsReveal}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="mb-1 flex min-w-0 shrink-0 items-center gap-1 pl-[18px] pr-3 pt-1">
            <span className="min-w-0 flex-1 truncate text-sm font-normal text-og-fg-label">
              {search ? "Search results" : browseControlsActive ? "Browse sessions" : "Sessions"}
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={openSearchDialog}
                  aria-label="Search sessions"
                  aria-haspopup="dialog"
                  aria-keyshortcuts={searchShortcut?.ariaKeys}
                  className="shrink-0 text-og-fg-label hover:text-og-fg pointer-coarse:size-11"
                >
                  <SearchIcon aria-hidden="true" className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <TooltipWithKeys label="Search sessions" shortcut={searchShortcut} />
              </TooltipContent>
            </Tooltip>
            {channelMode ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="New project"
                    onClick={() => setChannelDialogOpen(true)}
                    className="shrink-0 text-og-fg-label hover:text-og-fg pointer-coarse:size-11"
                  >
                    <FolderPlusIcon className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">New project</TooltipContent>
              </Tooltip>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={
                    needsYouOnly
                      ? "Session view, showing sessions that need you"
                      : needsYouCount > 0
                        ? `Session view, ${needsYouCount} ${needsYouCount === 1 ? "session needs" : "sessions need"} you`
                        : browseControlsActive
                          ? "Session view, customized"
                          : "Session view"
                  }
                  className="relative shrink-0 text-og-fg-label hover:text-og-fg pointer-coarse:size-11"
                >
                  <ListFilterIcon className="size-3.5" />
                  {needsYouCount > 0 && !needsYouOnly ? (
                    <span
                      data-needs-you-dot
                      className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-og-status-waiting"
                    />
                  ) : browseControlsActive ? (
                    <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-og-accent" />
                  ) : null}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <SessionBrowseOrderControls
                  groupBy={browseGroupBy}
                  onGroupByChange={(groupBy) => updateBrowsePreferences({ groupBy })}
                  sortBy={browseSortBy}
                  onSortByChange={(sortBy) => updateBrowsePreferences({ sortBy })}
                  status={browseStatusPreference}
                  needsYouCount={needsYouCount}
                  onStatusChange={(status) => updateBrowsePreferences({ status })}
                  mineOnly={mineOnly}
                  onMineOnlyChange={(next) => updateBrowsePreferences({ mineOnly: next })}
                  showEmptyGroups={showEmptyGroups}
                  onShowEmptyGroupsChange={(show) =>
                    updateBrowsePreferences({ showEmptyGroups: show })
                  }
                  appsPlacement={appsPlacement ?? undefined}
                  onAppsPlacementChange={shellSlots.onAppsPlacementChange}
                />
                <DropdownMenuSeparator />
                {ungroupedShowLess ? (
                  <DropdownMenuItem onSelect={ungroupedShowLess}>
                    <ChevronsDownUpIcon aria-hidden="true" />
                    Show less
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  onSelect={() =>
                    void navigate({
                      to: "/workspaces/$workspaceId/archived",
                      params: { workspaceId: rail.workspaceId },
                    })
                  }
                >
                  Archived
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div
            ref={listRef}
            role="region"
            tabIndex={-1}
            aria-label={search ? "Session search results" : "Sessions"}
            data-sessionpin-session-list
            onKeyDown={onKeyDown}
            onPointerDown={() => {
              // Direct reader input cancels a reveal whose target has not mounted
              // yet. A generic scroll handler cannot distinguish that input from
              // browser anchoring caused by page merges and other DOM reflow.
              cancelSessionRowRevealIntent(rowRevealIntent);
            }}
            onTouchStart={() => {
              cancelSessionRowRevealIntent(rowRevealIntent);
            }}
            onWheel={() => {
              cancelSessionRowRevealIntent(rowRevealIntent);
            }}
            className="min-w-0 pb-2 pl-2 pr-3"
          >
            <p className="sr-only" aria-live="polite" aria-atomic="true">
              {announcement}
            </p>
            {(loading && allSessions.length === 0) ||
            (channelMode && channelsQuery.loading && channels.length === 0) ||
            appRowsPending ? (
              // The second clause holds the skeleton until the initial channels
              // read resolves, so the rail paints Recents/workstreams directly
              // instead of flashing the old recency layout first. The third
              // holds it until the person's choice of app rows is known.
              <SessionListSkeleton />
            ) : error && allSessions.length === 0 ? (
              <div role="alert" className="px-2 py-3 text-xs text-og-fg-subtle">
                Session history is unavailable.{" "}
                <button
                  type="button"
                  className="underline hover:text-og-fg"
                  onClick={() => void refresh()}
                >
                  Retry
                </button>
              </div>
            ) : flat.length === 0 &&
              !showEmptyGroups &&
              (search || browseControlsActive) &&
              (search || browseStatus === "active") ? (
              <div className="px-2 py-4 text-center text-xs text-og-fg-subtle">
                <p>
                  {needsYouOnly && !search
                    ? "Nothing needs you right now."
                    : "No sessions match this view."}
                </p>
                {matchingResultsPagination ? (
                  <SessionGroupPaginationControl {...matchingResultsPagination} className="mt-2" />
                ) : null}
                <button
                  type="button"
                  className="mt-2 min-h-8 rounded-og-md px-2 underline hover:text-og-fg pointer-coarse:min-h-11"
                  onClick={() => {
                    updateSearchDraft("");
                    clearBrowseControls();
                  }}
                >
                  {needsYouOnly && !search ? "Show all sessions" : "Clear search and filters"}
                </button>
              </div>
            ) : (browseSessions.length === 0 && !hierarchyMode) ||
              (!search &&
                !browseControlsActive &&
                allSessions.length === 0 &&
                pinnedNodes.length === 0) ? (
              <EmptySessions />
            ) : (
              <>
                {pinnedNodes.length > 0 ? (
                  <>
                    <PinnedJumpNumbers.Provider value={pinnedJumpNumbers}>
                      <PinnedParentTitles.Provider value={pinnedParentTitles}>
                        <SessionGroup
                          label="Pinned"
                          nodes={pinnedNodes}
                          localDeliveryAttention={localDeliveryAttention}
                          flat={flat}
                          activeSessionId={activeSessionId}
                          focusIndex={focusIndex}
                          onFocusSession={setFocusedSessionId}
                          expanded={expanded}
                          onToggleExpand={toggleExpand}
                          childPages={childPages}
                          onLoadMoreChildren={loadChildPage}
                          onRename={context.updateSessionTitle}
                          onPin={onPin}
                          channels={channels}
                          onMoveToChannel={onMoveToChannel}
                          onUpdateAttention={onUpdateAttention}
                          onArchive={onArchive}
                          onRequestDelete={setSessionPendingDelete}
                        />
                      </PinnedParentTitles.Provider>
                    </PinnedJumpNumbers.Provider>
                    {pinnedTruncated ? (
                      <p className="px-2 pb-2 text-[11px] text-og-fg-subtle" role="status">
                        Showing the 100 most recently pinned sessions. Older pins are omitted.
                      </p>
                    ) : null}
                  </>
                ) : null}
                {appsSection ? null : siteGroupsTruncatedNote}
                {browseStatus === "archived" ? null : channelMode ? (
                  renderedChannelSections.map((section) => (
                    <SessionGroup
                      key={section.key}
                      label={section.name}
                      channelId={section.channelId}
                      sectionId={`channel-${section.key}`}
                      channelHeader
                      completeCounts={projectTotals?.get(section.channelId)}
                      project={
                        section.channelId
                          ? channels.find((project) => project.id === section.channelId)
                          : undefined
                      }
                      onToggleProjectPin={onToggleProjectPin}
                      onEditProject={setProjectPendingEdit}
                      onShareProject={setProjectPendingShare}
                      onDeleteProject={setProjectPendingDelete}
                      draggedProjectId={draggedProjectId}
                      dragOverProjectId={dragOverProjectId}
                      onProjectDragStart={setDraggedProjectId}
                      onProjectDragOver={setDragOverProjectId}
                      onProjectDrop={(sourceProjectId, targetProjectId) => {
                        void onReorderProjects(sourceProjectId, targetProjectId);
                        setDraggedProjectId(null);
                        setDragOverProjectId(null);
                      }}
                      onProjectDragEnd={() => {
                        setDraggedProjectId(null);
                        setDragOverProjectId(null);
                      }}
                      sectionExpanded={!collapsedChannelSections.has(section.key)}
                      onToggleSection={() => toggleChannelSection(section.key)}
                      nodes={section.sessions}
                      visibleNodes={visibleNodesForGroup(
                        sessionPaginationProjectGroup(section.channelId, section.name).key,
                        section.sessions,
                      )}
                      pagination={
                        search
                          ? undefined
                          : paginationForGroup(
                              sessionPaginationProjectGroup(section.channelId, section.name),
                              null,
                              true,
                              section.sessions,
                            )
                      }
                      localDeliveryAttention={localDeliveryAttention}
                      flat={flat}
                      activeSessionId={activeSessionId}
                      focusIndex={focusIndex}
                      onFocusSession={setFocusedSessionId}
                      expanded={expanded}
                      onToggleExpand={toggleExpand}
                      childPages={childPages}
                      onLoadMoreChildren={loadChildPage}
                      onRename={context.updateSessionTitle}
                      onPin={onPin}
                      channels={channels}
                      onMoveToChannel={onMoveToChannel}
                      onUpdateAttention={onUpdateAttention}
                      onArchive={onArchive}
                      onRequestDelete={setSessionPendingDelete}
                    />
                  ))
                ) : (
                  <>
                    {browseGroupBy !== "none" &&
                    (forest.running.length > 0 || (showEmptyGroups && activePagination)) ? (
                      <SessionGroup
                        label="Active"
                        nodes={forest.running}
                        visibleNodes={visibleForest.running}
                        pagination={paginationForGroup(
                          {
                            key: "activity:active",
                            label: "Active",
                            kind: "activity",
                            group: "active",
                          },
                          nextCursor,
                          false,
                          forest.running,
                        )}
                        localDeliveryAttention={localDeliveryAttention}
                        flat={flat}
                        activeSessionId={activeSessionId}
                        focusIndex={focusIndex}
                        onFocusSession={setFocusedSessionId}
                        expanded={expanded}
                        onToggleExpand={toggleExpand}
                        childPages={childPages}
                        onLoadMoreChildren={loadChildPage}
                        onRename={context.updateSessionTitle}
                        onPin={onPin}
                        channels={channels}
                        onMoveToChannel={onMoveToChannel}
                        onUpdateAttention={onUpdateAttention}
                        onArchive={onArchive}
                        onRequestDelete={setSessionPendingDelete}
                      />
                    ) : null}
                    {renderedGroupedBuckets.map((bucket) => {
                      const paginationGroup = paginationGroupForBucket(bucket);
                      return (
                        <SessionGroup
                          key={bucket.group}
                          label={bucket.label}
                          hideHeading={browseGroupBy === "none"}
                          nodes={bucket.sessions}
                          visibleNodes={visibleNodesForGroup(
                            paginationGroup?.key ?? bucket.group,
                            bucket.sessions,
                          )}
                          pagination={
                            bucket === ungroupedBucket
                              ? ungroupedPagination
                              : paginationGroup
                                ? paginationForGroup(
                                    paginationGroup,
                                    nextCursor,
                                    browseGroupBy === "creator",
                                    bucket.sessions,
                                  )
                                : undefined
                          }
                          localDeliveryAttention={localDeliveryAttention}
                          flat={flat}
                          activeSessionId={activeSessionId}
                          focusIndex={focusIndex}
                          onFocusSession={setFocusedSessionId}
                          expanded={expanded}
                          onToggleExpand={toggleExpand}
                          childPages={childPages}
                          onLoadMoreChildren={loadChildPage}
                          onRename={context.updateSessionTitle}
                          onPin={onPin}
                          channels={channels}
                          onMoveToChannel={onMoveToChannel}
                          onUpdateAttention={onUpdateAttention}
                          onArchive={onArchive}
                          onRequestDelete={setSessionPendingDelete}
                        />
                      );
                    })}
                    {creatorDiscoveryPagination ? (
                      <SessionGroup
                        label="More creators"
                        nodes={[]}
                        pagination={creatorDiscoveryPagination}
                        localDeliveryAttention={localDeliveryAttention}
                        flat={flat}
                        activeSessionId={activeSessionId}
                        focusIndex={focusIndex}
                        onFocusSession={setFocusedSessionId}
                        expanded={expanded}
                        onToggleExpand={toggleExpand}
                        childPages={childPages}
                        onLoadMoreChildren={loadChildPage}
                        onRename={context.updateSessionTitle}
                        onPin={onPin}
                        channels={channels}
                        onMoveToChannel={onMoveToChannel}
                        onUpdateAttention={onUpdateAttention}
                        onArchive={onArchive}
                        onRequestDelete={setSessionPendingDelete}
                      />
                    ) : null}
                  </>
                )}
                {browseStatus !== "archived" &&
                browseGroupBy !== "none" &&
                browseGroupBy !== "creator" &&
                (!channelMode || search) &&
                workspacePagination ? (
                  <SessionGroupPaginationControl {...workspacePagination} />
                ) : null}
                {browseStatus !== "active" ? (
                  <SessionGroup
                    label="Archived"
                    sectionId="archived"
                    channelHeader
                    allowNewSession={false}
                    showSummary={false}
                    emptyLabel="No archived sessions"
                    sectionExpanded={archiveExpanded}
                    onToggleSection={() =>
                      setArchiveFolder({ generation: pageGeneration, expanded: !archiveExpanded })
                    }
                    nodes={archivedNodes}
                    visibleNodes={visibleNodesForGroup("archived", archivedNodes)}
                    pagination={paginationForGroup(
                      ARCHIVED_SESSION_GROUP,
                      null,
                      !search,
                      archivedNodes,
                    )}
                    localDeliveryAttention={localDeliveryAttention}
                    flat={flat}
                    activeSessionId={activeSessionId}
                    focusIndex={focusIndex}
                    onFocusSession={setFocusedSessionId}
                    expanded={expanded}
                    onToggleExpand={toggleExpand}
                    childPages={childPages}
                    onLoadMoreChildren={loadChildPage}
                    onRename={context.updateSessionTitle}
                    onPin={onPin}
                    channels={channels}
                    onMoveToChannel={onMoveToChannel}
                    onUpdateAttention={onUpdateAttention}
                    onArchive={onArchive}
                    onRequestDelete={setSessionPendingDelete}
                  />
                ) : null}
              </>
            )}
          </div>
          {appsSectionView}
          {projectPendingEdit ? (
            <ProjectProfileDialog
              key={projectPendingEdit.id}
              project={projectPendingEdit}
              open
              onOpenChange={(open) => {
                if (!open) setProjectPendingEdit(null);
              }}
              update={(change) => saveProjectProfile(projectPendingEdit, change)}
            />
          ) : null}
          <ChannelCreateDialog
            open={channelDialogOpen}
            name={channelNameDraft}
            busy={channelsQuery.mutating}
            audience={
              canMakeOnlyMeProject
                ? { value: channelAudienceDraft, onChange: setChannelAudienceDraft }
                : undefined
            }
            onNameChange={setChannelNameDraft}
            onOpenChange={(open) => {
              setChannelDialogOpen(open);
              if (!open) {
                setChannelNameDraft("");
                setChannelAudienceDraft("workspace");
              }
            }}
            onSubmit={() => void submitCreateChannel()}
          />
          <ConfirmDialog
            open={sessionPendingDelete !== null}
            onOpenChange={(open) => {
              if (!open) setSessionPendingDelete(null);
            }}
            title={
              <>Delete “{sessionPendingDelete ? sessionDisplayTitle(sessionPendingDelete) : ""}”?</>
            }
            description={
              sessionPendingDelete?.treeStats?.totalDescendants
                ? `This permanently deletes the chat and its ${sessionPendingDelete.treeStats.totalDescendants} sub-chats. A running chat is stopped first. This cannot be undone.`
                : "This permanently deletes the chat and its history. A running chat is stopped first. This cannot be undone."
            }
            confirmLabel="Delete"
            cancelAutoFocus
            onConfirm={onDeleteSession}
          />
          <ConfirmDialog
            open={projectPendingDelete !== null}
            onOpenChange={(open) => {
              if (!open) setProjectPendingDelete(null);
            }}
            title={<>Delete project “{projectPendingDelete?.name}”?</>}
            description="Its sessions will remain available in Default. This cannot be undone."
            confirmLabel="Delete project"
            cancelAutoFocus
            onConfirm={onDeleteProject}
          />
          <ConfirmDialog
            open={projectPendingShare !== null}
            onOpenChange={(open) => {
              if (!open) setProjectPendingShare(null);
            }}
            title={<>Share “{projectPendingShare?.name}” with the workspace?</>}
            description="Everyone in this workspace will see the project and can file their chats in it. Your Only me chats and apps in it stay Only me. A shared project can't be made Only me again."
            confirmLabel="Share project"
            cancelAutoFocus
            onConfirm={onShareProject}
          />
        </div>
      </WorkstreamRowContexts>
    </SiteRowActionsContext.Provider>
  );
}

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

/** Top-level sessions by id, so a spawned row can act on its workstream. */
const WorkstreamRootsContext = createContext<ReadonlyMap<string, Session> | null>(null);
/** How many older runs each expanded automation row shows, kept by the list. */
type ScheduledRunsRevealValue = {
  revealed: ReadonlyMap<string, number>;
  reveal: (sessionId: string, count: number) => void;
};
const ScheduledRunsReveal = createContext<ScheduledRunsRevealValue | null>(null);

/** The contexts rows read from the list: workstream roots and revealed runs. */
function WorkstreamRowContexts(props: {
  roots: ReadonlyMap<string, Session>;
  runsReveal: ScheduledRunsRevealValue;
  children: ReactNode;
}) {
  return (
    <WorkstreamRootsContext.Provider value={props.roots}>
      <ScheduledRunsReveal.Provider value={props.runsReveal}>
        {props.children}
      </ScheduledRunsReveal.Provider>
    </WorkstreamRootsContext.Provider>
  );
}

type SessionGroupPaginationProps = {
  group: SessionPaginationGroup;
  hasMore: boolean;
  loading: boolean;
  failed: boolean;
  isCurrent: () => boolean;
  revealCount?: number | undefined;
  onLoadMore: (group: SessionPaginationGroup) => Promise<boolean | void>;
  /** Collapses a window the person expanded back to its first rows. */
  onShowLess?: (() => void) | undefined;
};

function SessionGroupPaginationControl(
  props: SessionGroupPaginationProps & {
    className?: string | undefined;
    fallbackFocusId?: string | undefined;
  },
) {
  const {
    failed,
    fallbackFocusId,
    group,
    hasMore,
    isCurrent,
    loading,
    onLoadMore,
    onShowLess,
    revealCount,
  } = props;
  const buttonRef = useRef<HTMLButtonElement>(null);
  const groupRef = useRef(group);
  groupRef.current = group;
  const focusAttempt = useRef(0);
  const pendingFocus = useRef<{
    attempt: number;
    exhausted?: boolean | undefined;
    restore?: (() => void) | undefined;
    cancel: () => void;
  } | null>(null);
  useLayoutEffect(() => {
    if (!loading && hasMore) pendingFocus.current?.restore?.();
  }, [loading, hasMore]);
  useEffect(
    () => () => {
      // Removal can precede the promise's exhaustion result. Let that result
      // decide fallback; a settled surviving-control intent is abandoned here.
      if (pendingFocus.current?.exhausted === false) pendingFocus.current?.cancel();
    },
    [],
  );
  const loadWithFocus = useCallback(async () => {
    pendingFocus.current?.cancel();
    const button = buttonRef.current;
    const root = button?.closest<HTMLElement>("[data-sessionpin-session-list]") ?? null;
    const shouldRestoreFocus = document.activeElement === button;
    const requestedGroup = groupRef.current;
    const attempt = ++focusAttempt.current;
    let focusMoved = false;
    let cancelled = false;
    const observeFocus = (event: FocusEvent) => {
      if (event.target !== button && event.target !== document.body) focusMoved = true;
    };
    const cancel = () => {
      cancelled = true;
      document.removeEventListener("focusin", observeFocus, true);
      if (pendingFocus.current?.attempt === attempt) pendingFocus.current = null;
    };
    if (shouldRestoreFocus) {
      pendingFocus.current = { attempt, cancel };
      document.addEventListener("focusin", observeFocus, true);
    }
    let restoreScheduled = false;
    try {
      const exhausted = await onLoadMore(requestedGroup);
      if (!shouldRestoreFocus || !root || cancelled || exhausted === undefined) return;
      const restore = () => {
        if (cancelled) return;
        if (
          focusMoved ||
          focusAttempt.current !== attempt ||
          !isCurrent() ||
          groupRef.current.key !== requestedGroup.key ||
          !root.isConnected
        ) {
          cancel();
          return;
        }
        if (
          document.activeElement &&
          document.activeElement !== document.body &&
          document.activeElement !== button
        ) {
          cancel();
          return;
        }
        if (!exhausted) {
          if (
            !button ||
            buttonRef.current !== button ||
            !button.isConnected ||
            !root.contains(button)
          ) {
            cancel();
            return;
          }
          // The promise can settle before React commits disabled={false}.
          // Keep this intent for that commit instead of dropping focus to BODY.
          if (button.disabled) return;
          cancel();
          button.focus({ preventScroll: true });
          return;
        }
        cancel();
        const labelledFallback = fallbackFocusId ? document.getElementById(fallbackFocusId) : null;
        const fallback =
          labelledFallback && root.contains(labelledFallback)
            ? labelledFallback
            : (root.querySelector<HTMLElement>("a[data-session-row]") ?? root);
        fallback.focus();
      };
      pendingFocus.current = { attempt, exhausted, restore, cancel };
      restoreScheduled = true;
      requestAnimationFrame(restore);
    } finally {
      if (!restoreScheduled) cancel();
    }
  }, [onLoadMore, fallbackFocusId, isCurrent]);
  const isActiveGroup = group.kind === "activity" && group.group === "active";

  const action = loading ? "Loading" : failed ? "Retry" : "Load";
  // A fully shown group has no control; its header still offers Show less.
  if (!hasMore && !loading && !failed) return null;
  return (
    <div className={cn("px-2 py-1 text-center", props.className)}>
      <ShowLessContextMenu onShowLess={onShowLess} disabled={loading}>
        <button
          ref={buttonRef}
          type="button"
          disabled={loading || !hasMore}
          data-show-more-for={fallbackFocusId}
          aria-label={
            revealCount !== undefined
              ? loading
                ? `Loading sessions in ${group.label}`
                : failed
                  ? `Retry sessions in ${group.label}`
                  : `Show ${revealCount} more sessions in ${group.label}`
              : `${action} older sessions in ${group.label}`
          }
          onClick={() => void loadWithFocus()}
          className="min-h-8 rounded-og-md px-2 text-xs font-normal text-og-fg-muted hover:bg-og-hover hover:text-og-fg disabled:opacity-60 pointer-coarse:min-h-11"
        >
          {revealCount !== undefined
            ? loading
              ? "Loading…"
              : failed
                ? "Retry"
                : `Show ${revealCount} more`
            : isActiveGroup
              ? loading
                ? "Checking older active sessions…"
                : `${action} older active sessions`
              : loading
                ? "Loading older…"
                : failed
                  ? "Retry older"
                  : group.kind === "creatorDiscovery"
                    ? "Show more creators"
                    : group.kind === "results"
                      ? "Load older sessions"
                      : "Load older"}
        </button>
      </ShowLessContextMenu>
      {failed ? (
        <p role="status" className="mt-1 text-og-2xs text-og-status-failed">
          Older sessions in this group didn&apos;t load.
        </p>
      ) : null}
    </div>
  );
}

/**
 * Show less lives in a context menu (right-click, control-click or a touch
 * long-press) on a group's Show more control and header, so the list keeps a
 * single visible control. The menu is offered only when collapsing hides rows.
 * Props and ref from an outer `asChild` trigger (a tooltip) reach the child.
 */
const ShowLessContextMenu = /* @__PURE__ */ forwardRef<
  HTMLElement,
  Omit<ComponentPropsWithoutRef<typeof ContextMenuTrigger>, "asChild" | "disabled" | "children"> & {
    onShowLess?: (() => void) | undefined;
    // A Show more still loading would reopen the window this collapses.
    disabled?: boolean | undefined;
    children: ReactElement;
  }
>(function ShowLessContextMenu({ onShowLess, disabled, children, ...triggerProps }, ref) {
  return (
    <ContextMenu>
      <ContextMenuTrigger
        {...triggerProps}
        ref={ref}
        asChild
        disabled={!onShowLess || Boolean(disabled)}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onShowLess?.()}>
          <ChevronsDownUpIcon aria-hidden="true" />
          Show less
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
});

function sessionGroupSectionId(label: string, sectionId?: string) {
  return `session-group-${sectionId ?? label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

/** After Show less, keep the reader at the group whose rows just shrank. */
function revealSessionGroupControl(sectionId: string) {
  requestAnimationFrame(() => {
    const target =
      document.querySelector<HTMLElement>(`[data-show-more-for="${CSS.escape(sectionId)}"]`) ??
      document.getElementById(sectionId);
    target?.scrollIntoView?.({ block: "nearest" });
  });
}

function SessionGroup(props: {
  label: string;
  hideHeading?: boolean | undefined;
  /**
   * Stable DOM id suffix. Required for folder sections: labels are
   * user-controlled, so slugging them can collide with each other and with
   * the fixed groups ("Pinned", the synthetic "Recents").
   */
  sectionId?: string | undefined;
  /** Real folder id. Null identifies the synthetic Recents section. */
  channelId?: string | null | undefined;
  /** Folder-styled, collapsible header instead of the recency label. */
  channelHeader?: boolean | undefined;
  completeCounts?: RailStatusCounts | undefined;
  /** Archived folders are navigational only; new chats always start active. */
  allowNewSession?: boolean | undefined;
  project?: Channel | undefined;
  onToggleProjectPin?: ((project: Channel) => void) | undefined;
  onEditProject?: ((project: Channel) => void) | undefined;
  /** Offered on the owner's Only me project: share it with the workspace. */
  onShareProject?: ((project: Channel) => void) | undefined;
  onDeleteProject?: ((project: Channel) => void) | undefined;
  draggedProjectId?: string | null | undefined;
  dragOverProjectId?: string | null | undefined;
  onProjectDragStart?: ((projectId: string) => void) | undefined;
  onProjectDragOver?: ((projectId: string) => void) | undefined;
  onProjectDrop?: ((sourceProjectId: string, targetProjectId: string) => void) | undefined;
  onProjectDragEnd?: (() => void) | undefined;
  /** Archive is a destination, not an attention summary. */
  showSummary?: boolean | undefined;
  sectionExpanded?: boolean | undefined;
  onToggleSection?: (() => void) | undefined;
  nodes: SessionTreeNode[];
  /** Keyboard navigation uses this same disclosure window. Summaries retain all loaded nodes. */
  visibleNodes?: SessionTreeNode[] | undefined;
  emptyLabel?: string | undefined;
  pagination?: SessionGroupPaginationProps | undefined;
  localDeliveryAttention: ReadonlyMap<string, number>;
  flat: Session[];
  activeSessionId: string | null;
  focusIndex: number;
  onFocusSession: (sessionId: string) => void;
  expanded: ReadonlySet<string>;
  onToggleExpand: (sessionId: string) => void;
  childPages: ReadonlyMap<string, ChildPageState>;
  onLoadMoreChildren: (sessionId: string, cursor?: string) => Promise<void>;
  onRename: RenameFn;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
}) {
  const [sessionDragOver, setSessionDragOver] = useState(false);
  const moveSite = useContext(SiteRowActionsContext)?.move;
  const sectionId = sessionGroupSectionId(props.label, props.sectionId);
  const sectionExpanded = props.channelHeader ? Boolean(props.sectionExpanded) : true;
  const loadedSummary = summarizeRailNodes(props.nodes, props.localDeliveryAttention);
  const summary = props.completeCounts
    ? summarizeRailStatusCounts({
        ...props.completeCounts,
        sendFailed: loadedSummary.kind === "send_failed" ? loadedSummary.count : 0,
      })
    : loadedSummary;
  const collapsedSelection = props.channelHeader
    ? findSessionTreeNode(props.nodes, props.activeSessionId)
    : null;
  const renderedNodes = sectionExpanded
    ? (props.visibleNodes ?? props.nodes)
    : collapsedSelection
      ? [collapsedSelection]
      : [];
  const treeExpanded = sectionExpanded ? props.expanded : EMPTY_SESSION_IDS;
  const projectDescription = props.project?.description?.trim() || null;
  const projectDescriptionId = useId();
  const paginationShowLess = props.pagination?.onShowLess;
  const showLessDisabled = Boolean(props.pagination?.loading);
  // A collapsed section shows none of its rows, so there is nothing to hide.
  const showLess =
    paginationShowLess && sectionExpanded
      ? () => {
          paginationShowLess();
          revealSessionGroupControl(sectionId);
        }
      : undefined;
  const sectionToggle = (
    <ShowLessContextMenu onShowLess={showLess} disabled={showLessDisabled}>
      <button
        id={sectionId}
        type="button"
        aria-expanded={sectionExpanded}
        aria-controls={renderedNodes.length > 0 ? `${sectionId}-sessions` : undefined}
        onClick={props.onToggleSection}
        // A described project explains itself in a tooltip instead.
        title={projectDescription ? undefined : `${summary.label} · ${summary.total} total`}
        aria-describedby={projectDescription ? projectDescriptionId : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 py-1 pl-1.5 text-left text-sm font-normal text-og-fg"
      >
        <span className="flex w-4 shrink-0 items-center">
          <ProjectGlyph project={props.project} open={sectionExpanded} />
        </span>
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        {props.project?.visibility === "private" ? (
          <>
            <LockIcon aria-hidden="true" className="size-3 shrink-0 text-og-fg-subtle" />
            <span className="sr-only">Only me</span>
          </>
        ) : null}
        {props.showSummary !== false ? (
          // The row's actions sit where the summary is, on the translucent
          // hover wash, so the summary steps aside while they show.
          <span
            className={cn(
              "inline-flex shrink-0",
              (props.project || props.allowNewSession !== false) &&
                "group-hover/section:invisible group-focus-within/section:invisible pointer-coarse:invisible",
            )}
          >
            <RailTrailingMetadata summary={summary} />
          </span>
        ) : null}
      </button>
    </ShowLessContextMenu>
  );
  return (
    <div role="group" aria-label={props.label} className="mb-1.5 min-w-0">
      {props.channelHeader ? (
        <div
          draggable={Boolean(props.project)}
          onDragStart={(event: DragEvent<HTMLDivElement>) => {
            if (!props.project) return;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData(PROJECT_DRAG_TYPE, props.project.id);
            props.onProjectDragStart?.(props.project.id);
          }}
          onDragOver={(event: DragEvent<HTMLDivElement>) => {
            if (
              event.dataTransfer.types.includes(SESSION_DRAG_TYPE) ||
              (moveSite && event.dataTransfer.types.includes(SITE_DRAG_TYPE))
            ) {
              if (props.allowNewSession === false) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setSessionDragOver(true);
              return;
            }
            if (!props.project || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            props.onProjectDragOver?.(props.project.id);
          }}
          onDrop={(event: DragEvent<HTMLDivElement>) => {
            setSessionDragOver(false);
            if (moveSite && event.dataTransfer.types.includes(SITE_DRAG_TYPE)) {
              event.preventDefault();
              event.stopPropagation();
              if (props.allowNewSession === false) return;
              const dragged = readSiteRowDragPayload(event.dataTransfer.getData(SITE_DRAG_TYPE));
              const destination = props.channelId ?? null;
              if (dragged && dragged.channelId !== destination)
                moveSite(
                  { siteId: dragged.siteId, title: dragged.title },
                  dragged.channelId,
                  destination,
                );
              return;
            }
            if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) {
              event.preventDefault();
              event.stopPropagation();
              if (props.allowNewSession === false) return;
              const session = props.flat.find(
                (candidate) => candidate.id === event.dataTransfer.getData(SESSION_DRAG_TYPE),
              );
              if (session && session.parentSessionId === null && !session.archived) {
                void props.onMoveToChannel(session, props.channelId ?? null, "row");
              }
              return;
            }
            if (!props.project || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
            event.preventDefault();
            const sourceProjectId = event.dataTransfer.getData(PROJECT_DRAG_TYPE);
            if (sourceProjectId) props.onProjectDrop?.(sourceProjectId, props.project.id);
          }}
          onDragEnd={props.onProjectDragEnd}
          onDragLeave={() => setSessionDragOver(false)}
          className={cn(
            sessionDragOver && "bg-og-surface-2 ring-1 ring-og-accent",
            "group/section relative flex h-8 w-full min-w-0 items-center rounded-og-md pr-1 text-og-fg hover:bg-og-hover pointer-coarse:h-11",
            props.project && "cursor-grab active:cursor-grabbing",
            props.project && props.draggedProjectId === props.project.id && "opacity-45",
            props.project &&
              props.dragOverProjectId === props.project.id &&
              props.draggedProjectId !== props.project.id &&
              "ring-1 ring-inset ring-og-surface-2",
          )}
        >
          {projectDescription ? (
            <Tooltip delayDuration={400}>
              <TooltipTrigger asChild>{sectionToggle}</TooltipTrigger>
              <TooltipContent side="right" className="max-w-72 whitespace-pre-line text-pretty">
                {projectDescription}
              </TooltipContent>
            </Tooltip>
          ) : (
            sectionToggle
          )}
          {projectDescription ? (
            <span id={projectDescriptionId} hidden>
              {projectDescription}
            </span>
          ) : null}
          {props.project ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Actions for ${props.label}`}
                  className={cn(
                    "absolute top-1/2 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-og-md text-og-fg-subtle opacity-0 transition-opacity hover:bg-og-hover hover:text-og-fg focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-og-surface-2 group-hover/section:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100",
                    props.allowNewSession !== false ? "right-7" : "right-0.5",
                  )}
                >
                  <EllipsisIcon aria-hidden="true" className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="right">
                <DropdownMenuItem onSelect={() => props.onEditProject?.(props.project!)}>
                  <PencilIcon aria-hidden="true" />
                  Edit project…
                </DropdownMenuItem>
                {props.project.visibility === "private" && props.onShareProject ? (
                  <DropdownMenuItem onSelect={() => props.onShareProject?.(props.project!)}>
                    <UsersIcon aria-hidden="true" />
                    Share with workspace…
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={() => props.onToggleProjectPin?.(props.project!)}>
                  <PinIcon
                    aria-hidden="true"
                    className={props.project.pinned ? "size-4 fill-current" : "size-4"}
                  />
                  {props.project.pinned ? "Unpin project" : "Pin project"}
                </DropdownMenuItem>
                {showLess && !showLessDisabled ? (
                  <DropdownMenuItem onSelect={showLess}>
                    <ChevronsDownUpIcon aria-hidden="true" />
                    Show less
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => props.onDeleteProject?.(props.project!)}
                >
                  <Trash2Icon aria-hidden="true" />
                  Delete project
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {props.allowNewSession !== false ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <NewSessionLink
                  channelId={props.channelId}
                  aria-label={`New chat in ${props.label}`}
                  className="absolute right-0.5 top-1/2 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-og-md text-og-fg-subtle opacity-0 transition-opacity hover:bg-og-hover hover:text-og-fg focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-og-surface-2 group-hover/section:opacity-100 pointer-coarse:right-0 pointer-coarse:size-9 pointer-coarse:opacity-100"
                >
                  <PlusIcon aria-hidden="true" className="size-3.5" />
                </NewSessionLink>
              </TooltipTrigger>
              <TooltipContent side="right">New chat in {props.label}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      ) : (
        <ShowLessContextMenu onShowLess={showLess} disabled={showLessDisabled}>
          <p
            id={sectionId}
            // Reachable by Tab only while its menu has something to offer.
            tabIndex={showLess && !showLessDisabled && !props.hideHeading ? 0 : -1}
            className={
              props.hideHeading
                ? "sr-only"
                : "px-1.5 pb-0.5 pt-2 text-og-2xs font-normal uppercase tracking-wider text-og-fg-muted"
            }
          >
            {props.label}
          </p>
        </ShowLessContextMenu>
      )}
      {renderedNodes.length > 0 ? (
        <div
          id={`${sectionId}-sessions`}
          role="list"
          aria-label={`${props.label} sessions`}
          className="grid min-w-0 grid-cols-1 gap-px"
        >
          {renderedNodes.map((node) => (
            <SessionTreeRow
              key={node.session.id}
              node={node}
              localDeliveryAttention={props.localDeliveryAttention}
              depth={0}
              flat={props.flat}
              activeSessionId={props.activeSessionId}
              focusIndex={props.focusIndex}
              onFocusSession={props.onFocusSession}
              expanded={treeExpanded}
              onToggleExpand={props.onToggleExpand}
              childPages={props.childPages}
              onLoadMoreChildren={props.onLoadMoreChildren}
              onRename={props.onRename}
              onPin={props.onPin}
              channels={props.channels}
              onMoveToChannel={props.onMoveToChannel}
              onUpdateAttention={props.onUpdateAttention}
              onArchive={props.onArchive}
              onRequestDelete={props.onRequestDelete}
            />
          ))}
        </div>
      ) : null}
      {sectionExpanded && renderedNodes.length === 0 && props.emptyLabel && !props.pagination ? (
        <p className="px-6 py-2 text-xs text-og-fg-subtle">{props.emptyLabel}</p>
      ) : null}
      {sectionExpanded && props.pagination ? (
        <SessionGroupPaginationControl
          {...props.pagination}
          onShowLess={showLess}
          fallbackFocusId={sectionId}
        />
      ) : null}
    </div>
  );
}

/**
 * A Site row. Its conversations stay nested under it whichever session is
 * open: collapsed it shows only the selected one, expanded it lists them all.
 */
function SiteSessionGroupRow(props: Parameters<typeof SessionTreeRow>[0]) {
  const { node } = props;
  const origin = node.siteGroup!;
  const key = node.session.id;
  const expanded = props.expanded.has(key);
  const summary = summarizeRailNodes([node], props.localDeliveryAttention);
  const selected = selectedDescendantNode(node, props.activeSessionId);
  const children = expanded ? node.children : selected ? [selected] : [];
  const page = props.childPages.get(key);
  const count = siteRowConversationCount(node);
  const activeSiteId = useRouterState({
    select: (state): string | null => railRouteSelection(state.location).siteId,
  });
  return (
    <div role="listitem" className="min-w-0">
      <SiteSessionGroupHeading
        origin={origin}
        workspaceId={node.session.workspaceId}
        active={activeSiteId === origin.siteId && props.activeSessionId === null}
        expanded={expanded}
        onToggle={() => props.onToggleExpand(key)}
        summary={summary}
        count={count}
        relativeTime={relativeTimeLabel(t, node.session.updatedAt)}
        depth={props.depth}
        pinned={node.session.pinned === true}
        channelId={parseSiteRowKey(key)?.channelId}
        channels={props.channels}
      />
      {children.length > 0 || (expanded && page) ? (
        <div role="list" aria-label={`Conversations from ${origin.title}`}>
          {children.map((child) => (
            <SessionTreeRow
              key={child.session.id}
              {...props}
              node={child}
              depth={props.depth + 1}
              nestedInSiteId={origin.siteId}
            />
          ))}
          {expanded && page?.loading && page.feedbackVisible ? (
            <TreeLoadRow depth={props.depth + 1} text="Loading conversations…" />
          ) : null}
          {expanded && page?.failed && page.feedbackVisible ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Retry loading conversations"
              onClick={() => void props.onLoadMoreChildren(key, page.retryCursor ?? undefined)}
            />
          ) : null}
          {expanded && !page?.loading && !page?.failed && page?.nextCursor ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Show more"
              onClick={() => void props.onLoadMoreChildren(key, page.nextCursor!)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SessionTreeRow(props: {
  node: SessionTreeNode;
  localDeliveryAttention: ReadonlyMap<string, number>;
  depth: number;
  flat: Session[];
  activeSessionId: string | null;
  focusIndex: number;
  onFocusSession: (sessionId: string) => void;
  expanded: ReadonlySet<string>;
  onToggleExpand: (sessionId: string) => void;
  childPages: ReadonlyMap<string, ChildPageState>;
  onLoadMoreChildren: (sessionId: string, cursor?: string) => Promise<void>;
  onRename: RenameFn;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
  /** Listed under its Site row: opens in that Site's view, which names the Site. */
  nestedInSiteId?: string | undefined;
  /** Listed among the runs of this automation, under its newest run. */
  nestedInRunsOf?: string | null | undefined;
}) {
  const { node } = props;
  if (node.siteGroup) return <SiteSessionGroupRow {...props} />;
  const index = props.flat.indexOf(node.session);
  const directChildCount = node.session.treeStats?.directChildren ?? node.children.length;
  // An automation row stands for its older runs too: those a folded list read
  // counted, and those folded in client-side (take whichever is larger).
  const taskId = scheduledTaskIdOf(node.session);
  const scheduledRuns =
    taskId !== null && taskId === props.nestedInRunsOf ? null : scheduledRunsOf(node.session);
  const olderRuns = Math.max(0, (scheduledRuns?.count ?? 1) - 1);
  const runsKey = olderRuns > 0 && taskId ? scheduledRunsBranchKey(taskId) : null;
  const runsPage = runsKey ? props.childPages.get(runsKey) : undefined;
  // Server treeStats only counts spawned descendants.
  const childCount = Math.max(
    (node.session.treeStats?.totalDescendants ?? 0) + olderRuns,
    node.children.length,
  );
  const childCountTruncated =
    (node.session.treeStats?.truncated ?? false) || scheduledRuns?.truncated === true;
  const hasChildren = directChildCount > 0 || node.children.length > 0 || olderRuns > 0;
  const aggregateStatus = summarizeRailRow(node, props.localDeliveryAttention);
  const isExpanded = props.expanded.has(node.session.id);
  const childPage = props.childPages.get(node.session.id);
  // A collapsed branch keeps only its selected descendant visible, rendered as
  // the same ordinary row used by the expanded list. This preserves context
  // without opening the whole branch or introducing a second navigation shape.
  const collapsedSelectedNode = !isExpanded
    ? selectedDescendantNode(node, props.activeSessionId)
    : null;
  const title = sessionDisplayTitle(node.session);
  const hasVisibleChildRegion = Boolean(collapsedSelectedNode || (isExpanded && childCount > 0));
  // Its own spawned sessions, then the older runs revealed so far; keyboard
  // order walks the same rows.
  const runsReveal = useContext(ScheduledRunsReveal);
  const {
    spawned: spawnedChildren,
    runs: runChildren,
    shownRuns,
  } = expandedRowChildren(
    node,
    props.nestedInRunsOf ?? null,
    runsReveal?.revealed.get(node.session.id) ?? SCHEDULED_RUNS_STEP,
    props.activeSessionId,
  );
  // Show less, in the row's and the control's context menus, goes back to the
  // first step, and is offered only when that hides runs: the open run always
  // stays shown, and with every run shown the control is gone.
  const runsShowLess =
    isExpanded &&
    runsKey &&
    runsReveal &&
    expandedRowChildren(
      node,
      props.nestedInRunsOf ?? null,
      SCHEDULED_RUNS_STEP,
      props.activeSessionId,
    ).shownRuns.length < shownRuns.length
      ? () => runsReveal.reveal(node.session.id, SCHEDULED_RUNS_STEP)
      : undefined;
  const renderChild = (child: SessionTreeNode) => (
    <SessionTreeRow
      key={child.session.id}
      node={child}
      localDeliveryAttention={props.localDeliveryAttention}
      depth={props.depth + 1}
      flat={props.flat}
      activeSessionId={props.activeSessionId}
      focusIndex={props.focusIndex}
      onFocusSession={props.onFocusSession}
      expanded={props.expanded}
      onToggleExpand={props.onToggleExpand}
      childPages={props.childPages}
      onLoadMoreChildren={props.onLoadMoreChildren}
      onRename={props.onRename}
      onPin={props.onPin}
      channels={props.channels}
      onMoveToChannel={props.onMoveToChannel}
      onUpdateAttention={props.onUpdateAttention}
      onArchive={props.onArchive}
      onRequestDelete={props.onRequestDelete}
      nestedInRunsOf={taskId}
    />
  );
  return (
    <div role="listitem" className="min-w-0">
      <SessionRow
        session={node.session}
        runOfAutomation={taskId !== null && taskId === props.nestedInRunsOf}
        index={index}
        depth={props.depth}
        childCount={childCount}
        childCountTruncated={childCountTruncated}
        hasChildren={hasChildren}
        expanded={isExpanded}
        aggregateStatus={aggregateStatus}
        onToggleExpand={() => props.onToggleExpand(node.session.id)}
        active={node.session.id === props.activeSessionId}
        focused={index >= 0 && index === props.focusIndex}
        onFocus={() => props.onFocusSession(node.session.id)}
        onRename={props.onRename}
        onPin={props.onPin}
        channels={props.channels}
        onMoveToChannel={props.onMoveToChannel}
        onUpdateAttention={props.onUpdateAttention}
        onArchive={props.onArchive}
        onRequestDelete={props.onRequestDelete}
        nestedInSiteId={props.nestedInSiteId}
        onShowLessRuns={runsShowLess}
      />
      {hasVisibleChildRegion ? (
        <div role="list" aria-label={`Spawned sessions from ${title}`}>
          {collapsedSelectedNode ? (
            <SessionTreeRow
              node={collapsedSelectedNode}
              localDeliveryAttention={props.localDeliveryAttention}
              depth={props.depth + 1}
              flat={props.flat}
              activeSessionId={props.activeSessionId}
              focusIndex={props.focusIndex}
              onFocusSession={props.onFocusSession}
              expanded={props.expanded}
              onToggleExpand={props.onToggleExpand}
              childPages={props.childPages}
              onLoadMoreChildren={props.onLoadMoreChildren}
              onRename={props.onRename}
              onPin={props.onPin}
              channels={props.channels}
              onMoveToChannel={props.onMoveToChannel}
              onUpdateAttention={props.onUpdateAttention}
              onArchive={props.onArchive}
              onRequestDelete={props.onRequestDelete}
              nestedInRunsOf={taskId}
            />
          ) : null}
          {childCount > 0 && isExpanded ? spawnedChildren.map(renderChild) : null}
          {isExpanded && childPage?.loading && childPage.feedbackVisible ? (
            <TreeLoadRow depth={props.depth + 1} text="Loading sessions…" />
          ) : null}
          {isExpanded && childPage?.failed && childPage.feedbackVisible ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Retry loading sessions"
              onClick={() =>
                void props.onLoadMoreChildren(node.session.id, childPage.retryCursor ?? undefined)
              }
            />
          ) : null}
          {isExpanded && !childPage?.loading && !childPage?.failed && childPage?.nextCursor ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Show more"
              onClick={() => void props.onLoadMoreChildren(node.session.id, childPage.nextCursor!)}
            />
          ) : null}
          {isExpanded && runsKey ? (
            <ScheduledRunsBranch
              depth={props.depth + 1}
              title={title}
              runs={runChildren}
              shown={shownRuns}
              onReveal={(count) => runsReveal?.reveal(node.session.id, count)}
              onShowLess={runsShowLess}
              page={runsPage}
              olderRuns={scheduledRuns?.truncated ? undefined : olderRuns}
              onLoad={(cursor) => void props.onLoadMoreChildren(runsKey, cursor)}
              renderRun={renderChild}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The filters a folded automation row was counted under. Its older runs are
 * read with exactly these, so the count and the expanded runs are one set.
 */
type ScheduledRunsReadFilters = Pick<
  SessionListPageOptions,
  | "needsYouOnly"
  | "mineOnly"
  | "search"
  | "siteConversations"
  | "channelId"
  | "createdBy"
  | "updatedFrom"
  | "updatedBefore"
  | "createdFrom"
  | "createdBefore"
>;

/** A folded row whose count carries the filters it was taken under. */
function withScheduledRunsReadFilters<T extends Session>(
  session: T,
  readFilters: ScheduledRunsReadFilters,
): T {
  const runs = scheduledRunsOf(session);
  return runs ? { ...session, scheduledRuns: { ...runs, readFilters } } : session;
}

function scheduledRunsReadFiltersOf(session: Session): ScheduledRunsReadFilters | undefined {
  return (scheduledRunsOf(session) as { readFilters?: ScheduledRunsReadFilters } | null)
    ?.readFilters;
}

/**
 * The older runs of an expanded automation row, revealed a group step at a
 * time under the group's "Show N more" control, indented under the run and
 * saying "Loading…" and "Retry" in place. Runs are read fifty at a time behind
 * it. The list keeps how many are shown (`expandedRowChildren`), so keyboard
 * order matches; closing the row with its chevron forgets it.
 */
function ScheduledRunsBranch(props: {
  depth: number;
  title: string;
  /** Every loaded older run, in listed order. */
  runs: readonly SessionTreeNode[];
  /** The runs revealed so far: a prefix of `runs`. */
  shown: readonly SessionTreeNode[];
  onReveal: (count: number) => void;
  /** Back to the first step; absent when that would hide nothing. */
  onShowLess: (() => void) | undefined;
  page: ChildPageState | undefined;
  /** Older runs the row's count stands for, unless the count is a lower bound. */
  olderRuns: number | undefined;
  onLoad: (cursor?: string) => void;
  renderRun: (run: SessionTreeNode) => ReactNode;
}) {
  const { page, shown } = props;
  // A quiet refresh keeps the control as it was.
  const loading = page?.loading === true && page.feedbackVisible;
  const failed = !loading && page?.failed === true && page.feedbackVisible;
  const moreListed = props.runs.length > shown.length;
  // A row opened without a click (an active route below it) has read nothing yet.
  const moreToRead = !page || Boolean(page.nextCursor);
  const remaining =
    props.olderRuns !== undefined ? Math.max(0, props.olderRuns - shown.length) : undefined;
  const offered = loading || failed || moreListed || (moreToRead && remaining !== 0);
  // Never promise more than the count, or the loaded runs, can still add.
  const count = Math.min(
    SCHEDULED_RUNS_STEP,
    remaining === undefined
      ? SCHEDULED_RUNS_STEP
      : Math.max(remaining, props.runs.length - shown.length),
  );
  return (
    <>
      {shown.map(props.renderRun)}
      {offered ? (
        <div role="listitem" style={{ paddingLeft: 20 + visualTreeDepth(props.depth) * 12 }}>
          {/* Show less, back to the first step, is in its context menu. */}
          <ShowLessContextMenu onShowLess={props.onShowLess} disabled={loading}>
            <button
              type="button"
              disabled={loading}
              aria-label={
                loading
                  ? `Loading runs of ${props.title}`
                  : failed
                    ? `Retry runs of ${props.title}`
                    : `Show ${count} more runs of ${props.title}`
              }
              onClick={() => {
                if (failed) return props.onLoad(page?.retryCursor ?? undefined);
                props.onReveal(shown.length + count);
                if (props.runs.length < shown.length + count && moreToRead)
                  props.onLoad(page?.nextCursor ?? undefined);
              }}
              className="min-h-8 rounded-og-md px-2 text-xs font-normal text-og-fg-muted hover:bg-og-hover hover:text-og-fg disabled:opacity-60 pointer-coarse:min-h-11"
            >
              {loading ? "Loading…" : failed ? "Retry" : `Show ${count} more`}
            </button>
          </ShowLessContextMenu>
        </div>
      ) : null}
    </>
  );
}

function TreeLoadRow({
  depth,
  text,
  onClick,
}: {
  depth: number;
  text: string;
  onClick?: (() => void) | undefined;
}) {
  const style = { paddingLeft: 26 + visualTreeDepth(depth) * 12 };
  return onClick ? (
    <div role="listitem">
      <button
        type="button"
        onClick={onClick}
        style={style}
        className="h-8 w-full rounded-og-md pr-2 text-left text-xs text-og-fg-muted hover:bg-og-hover hover:text-og-fg pointer-coarse:h-11"
      >
        {text}
      </button>
    </div>
  ) : (
    <div role="listitem">
      <div style={style} className="flex h-8 items-center text-xs text-og-fg-subtle" role="status">
        {text}
      </div>
    </div>
  );
}

/** The ⌘1 to ⌘9 number of each top-level pinned row; absent outside the Pinned section. */
const PinnedJumpNumbers = createContext<ReadonlyMap<string, number> | null>(null);
/** The parent chat's title for each pinned sub-agent row; absent outside the Pinned section. */
const PinnedParentTitles = createContext<ReadonlyMap<string, string> | null>(null);

/** "⌘3" while ⌘ is held on a pinned row that ⌘3 opens; otherwise nothing. */
function usePinnedJumpKey(sessionId: string, depth: number, mobile: boolean): string | undefined {
  const jumpNumber = useContext(PinnedJumpNumbers)?.get(sessionId);
  // Only where ⌘1 to ⌘9 work: browsers keep those keys for their own tabs.
  const pinnedKeys = useActionShortcut("go.pinnedChat");
  const platform = currentPlatform();
  const held = useHeldModifier(
    platform,
    Boolean(pinnedKeys && jumpNumber && depth === 0 && !mobile),
  );
  if (!held || !pinnedKeys || !jumpNumber) return undefined;
  return chordLabel({ ...pinnedKeys.chord, code: `Digit${jumpNumber}` }, platform);
}

function SessionRow(props: {
  session: Session;
  index: number;
  /** Nesting depth; children indent one step per level. */
  depth: number;
  /** Spawned-child count; a chevron + badge appear when > 0. */
  childCount: number;
  /** True when childCount is a server traversal lower bound. */
  childCountTruncated: boolean;
  hasChildren: boolean;
  expanded: boolean;
  /** One status for this session and every hidden descendant. */
  aggregateStatus: RailAggregateStatus;
  onToggleExpand: () => void;
  active: boolean;
  focused: boolean;
  onFocus: () => void;
  onRename: RenameFn;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
  nestedInSiteId?: string | undefined;
  /** Listed among its automation's runs: named by when it ran, not the automation. */
  runOfAutomation?: boolean | undefined;
  /** Back to the first step of the automation's revealed runs, when that hides any. */
  onShowLessRuns?: (() => void) | undefined;
}) {
  const rail = useRail();
  const context = useAppContext();
  const title = sessionDisplayTitle(props.session);
  const runLabel = props.runOfAutomation ? formatAbsoluteTime(props.session.createdAt) : null;
  const archiveTarget = useWorkstreamArchiveTarget(props.session);
  const rename = useInlineRename(props.session, props.onRename);
  const canEditProfile = useCanEditSessionProfile();
  const [profileOpen, setProfileOpen] = useState(false);
  const contextPinSelection = useRef(false);
  const chatOps = useChatOperations();
  const copyLinkKeys = useActionShortcut("chat.copyLink");
  const pinKeys = useActionShortcut("chat.pin");
  const hasChildren = props.hasChildren;
  const focusEvents = useUiEventTarget("window");
  const creator = useResolvedCreator(props.session.workspaceId, railRowCreator(props.session));
  const jumpKey = usePinnedJumpKey(props.session.id, props.depth, rail.isMobile);
  // Resting on the row reads the chat ahead, so it opens with its content.
  const openPrefetch = useSessionOpenPrefetch(
    context.client,
    rail.workspaceId,
    props.session.id,
    !props.active && !props.nestedInSiteId,
  );
  const pinnedParentTitles = useContext(PinnedParentTitles);
  const parentTitle =
    props.depth === 0 ? (pinnedParentTitles?.get(props.session.id) ?? null) : null;
  // A key press puts the person's attention elsewhere (⌘K right after opening a
  // chat, with the pointer still on its row), so the hover card gives way, as
  // tooltips do.
  const [hoverOpen, setHoverOpen] = useState(false);
  // Dragging the row (to split it beside a pane) is no hover. The card stays
  // closed from the drag's start until the pointer really moves over the row
  // again: after a drop the browser reports the pointer entering the row it
  // left, with no move, and the card would open there and stay.
  const hoverHeld = useRef(false);
  useEffect(() => {
    if (!hoverOpen || typeof document === "undefined") return;
    const close = () => setHoverOpen(false);
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, [hoverOpen]);
  // The right-click menu replaces the preview: it would otherwise stay drawn
  // over the menu, since the pointer is still on the row.
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  // Who started a session only adds information where other people work too.
  const personalWorkspace = isPersonalWorkspace(
    context.workspaces?.find((workspace) => workspace.id === rail.workspaceId) ?? null,
    null,
  );
  const waitingOnLabel = useWaitingOnLabel(rail.workspaceId, props.session.waitingOn);
  const stateLabel = sessionStateLabel(props.session, waitingOnLabel);
  const hoverDescendantCount = props.session.treeStats?.totalDescendants ?? props.childCount;
  const hoverDescendantCountTruncated =
    props.session.treeStats?.truncated ?? props.childCountTruncated;
  // The hover card is pointer/focus-only and not announced, so the row also
  // describes the same facts to assistive technology.
  const hoverDescriptionId = `session-hover-${useId().replaceAll(":", "")}`;
  const hoverDescription = sessionHoverDescription(
    sessionHoverFacts(props.session, {
      descendantCount: hoverDescendantCount,
      descendantCountTruncated: hoverDescendantCountTruncated,
    }),
  );
  const waiting = Boolean(sessionInputWait(props.session));
  const openToSide = useOpenToSide(props.session);
  const [, refreshWaitClock] = useState(0);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => refreshWaitClock(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [waiting]);
  const descendantLabel = sessionDescendantLabel(props.session);
  const childCountAria = sessionDescendantCountAria(props.childCount, props.childCountTruncated);
  const depthLabel = props.depth > MAX_VISUAL_TREE_DEPTH ? `Level ${props.depth + 1}` : null;
  const relativeTime = relativeTimeLabel(t, props.session.updatedAt);
  const automationWait = sessionAutomationWaitWords(t, props.session, { now: new Date() });
  // Indent nested rows without changing the root title column. Parents and
  // leaves reserve the same compact disclosure slot, so the chevron does not
  // push a parent title away from the leaf titles beside it.
  const indentStyle =
    props.depth > 0 ? { marginLeft: visualTreeDepth(props.depth) * 12 } : undefined;

  // The open session is a selected row: the selection fill, full-strength
  // text and a faint accent edge. The border is always present (transparent
  // otherwise) so selecting a row never shifts its contents.
  const rowClassName = cn(
    "group relative flex h-8 w-full items-center gap-1.5 rounded-og-md border py-1 pl-1.5 pr-1 text-left text-sm pointer-coarse:h-11 pointer-coarse:py-0",
    rail.isMobile && "h-12 py-1.5 pointer-coarse:h-12",
    props.active
      ? "border-og-accent/20 bg-og-selection text-og-fg"
      : "border-transparent text-og-fg-label hover:bg-og-hover hover:text-og-fg",
    // The roving tab stop shows the hover wash only while it holds keyboard
    // focus; otherwise it would read as a stray hover.
    !props.active && "has-[[data-session-focus]:focus-visible]:bg-og-hover",
  );

  const lead = (
    <span className="flex w-4 shrink-0 items-center" style={indentStyle}>
      {hasChildren ? (
        <button
          type="button"
          aria-label={props.expanded ? "Collapse spawned sessions" : "Expand spawned sessions"}
          aria-expanded={props.expanded}
          onClick={(event) => {
            event.stopPropagation();
            props.onToggleExpand();
          }}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-og-md text-og-fg-muted outline-hidden hover:text-og-fg focus-visible:ring-1 focus-visible:ring-og-accent pointer-coarse:h-11 pointer-coarse:w-11"
        >
          <ChevronRightIcon
            className={cn("size-3 shrink-0 transition-transform", props.expanded && "rotate-90")}
          />
        </button>
      ) : null}
    </span>
  );

  // While renaming, the row body becomes an inline input. SessionTreeRow owns
  // the listitem semantics so its spawned-session list can remain nested.
  if (rename.editing) {
    return (
      <div className={rowClassName}>
        {lead}
        <input
          ref={rename.inputRef}
          data-session-index={props.index}
          data-session-focus
          tabIndex={props.focused ? 0 : -1}
          onFocus={props.onFocus}
          value={rename.draft}
          onChange={(event) => rename.setDraft(event.target.value)}
          onBlur={() => void rename.commit()}
          onKeyDown={(event) => {
            // Keep keystrokes (incl. Arrow/Enter/Esc) inside the field, away
            // from the list's keyboard navigation.
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              void rename.commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              rename.cancel();
            }
          }}
          maxLength={SESSION_TITLE_MAX_LENGTH}
          aria-label="Session title"
          className="min-w-0 flex-1 truncate rounded-og-sm bg-transparent text-sm outline-hidden ring-1 ring-og-accent/40 focus-visible:ring-og-accent"
        />
        <RailTrailingMetadata
          summary={props.aggregateStatus}
          automationWait={automationWait?.kind ?? null}
          automationWaitLabel={automationWait?.label}
          relativeTime={rail.isMobile ? undefined : relativeTime}
          creator={creator}
        />
      </div>
    );
  }

  return (
    <ContextMenu
      onOpenChange={(open) => {
        setContextMenuOpen(open);
        if (open) setHoverOpen(false);
      }}
    >
      <ContextMenuTrigger asChild>
        <div className={rowClassName}>
          {lead}
          {props.nestedInSiteId ? null : <SiteOriginLink session={props.session} compact />}
          <HoverCard
            openDelay={100}
            closeDelay={80}
            open={hoverOpen && !contextMenuOpen}
            onOpenChange={(open) => setHoverOpen(open && !contextMenuOpen && !hoverHeld.current)}
          >
            <HoverCardTrigger asChild>
              <Link
                {...(props.nestedInSiteId
                  ? {
                      to: "/workspaces/$workspaceId/sites/$siteId",
                      params: { workspaceId: rail.workspaceId, siteId: props.nestedInSiteId },
                      search: { conversation: props.session.id },
                    }
                  : {
                      to: "/workspaces/$workspaceId/sessions/$sessionId",
                      params: { workspaceId: rail.workspaceId, sessionId: props.session.id },
                    })}
                draggable={props.session.parentSessionId === null && !props.session.archived}
                onDragStart={(event) => {
                  if (props.session.parentSessionId !== null || props.session.archived) {
                    event.preventDefault();
                    return;
                  }
                  event.stopPropagation();
                  hoverHeld.current = true;
                  setHoverOpen(false);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(SESSION_DRAG_TYPE, props.session.id);
                  event.dataTransfer.setData(
                    SESSION_WORKSPACE_DRAG_TYPE,
                    props.session.workspaceId,
                  );
                }}
                onPointerMove={() => {
                  hoverHeld.current = false;
                }}
                {...openPrefetch}
                data-session-index={props.index}
                data-session-focus
                data-session-row={props.session.id}
                tabIndex={props.focused ? 0 : -1}
                aria-current={props.active ? "page" : undefined}
                aria-label={sessionRowAccessibleName({
                  title: runLabel
                    ? `${runLabel}, ${title}`
                    : parentTitle
                      ? `${title}, in ${parentTitle}`
                      : title,
                  stateLabel,
                  pinned: Boolean(props.session.pinned),
                  statusLabel: props.aggregateStatus.label,
                  spawnedLabel: hasChildren
                    ? childCountAria.replace("descendant", "spawned")
                    : null,
                  creator,
                })}
                aria-describedby={hoverDescription ? hoverDescriptionId : undefined}
                onFocus={props.onFocus}
                onClick={(event) => {
                  if (openToSide && isOpenToSideClick(event)) {
                    // Alt-click would otherwise download the link.
                    event.preventDefault();
                    openToSide();
                    return;
                  }
                  if (isModifiedNavigationClick(event)) return;
                  if (
                    props.session.unread &&
                    !props.session.archived &&
                    document.visibilityState === "visible" &&
                    document.hasFocus()
                  ) {
                    const projection: SessionAttentionProjection = {
                      id: props.session.id,
                      workspaceId: props.session.workspaceId,
                      unread: false,
                      ...(props.session.attentionVersion !== undefined
                        ? { attentionVersion: props.session.attentionVersion }
                        : {}),
                      lastSequence: props.session.lastSequence,
                    };
                    // A rail click is already a foreground view. Commit its exact
                    // known frontier before route data loads so a fast second
                    // navigation cannot cancel the read.
                    notifySessionAttentionChanged(projection);
                    const acceptedTransition = context.captureWorkspaceInvocation(
                      props.session.workspaceId,
                    );
                    if (acceptedTransition) {
                      const acknowledge = (retry: boolean): void => {
                        void context.client
                          .updateSessionAttention(props.session.workspaceId, props.session.id, {
                            unread: false,
                            acknowledgedThroughSequence: props.session.lastSequence,
                          })
                          .then((updated) => {
                            if (
                              context.ownsWorkspaceInvocation(
                                props.session.workspaceId,
                                acceptedTransition,
                              )
                            ) {
                              notifySessionAttentionChanged(updated);
                            }
                          })
                          .catch(() => {
                            if (
                              retry &&
                              context.ownsWorkspaceInvocation(
                                props.session.workspaceId,
                                acceptedTransition,
                              )
                            ) {
                              acknowledge(false);
                            }
                          });
                      };
                      acknowledge(true);
                    }
                  }
                  if (!rail.isMobile) {
                    requestSessionComposerFocus(focusEvents, rail.workspaceId, props.session.id);
                  }
                  rail.setDrawerOpen(false);
                }}
                className="flex h-full min-w-0 flex-1 items-center gap-1 rounded-og-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 focus-visible:ring-offset-1 focus-visible:ring-offset-og-surface-1"
              >
                <SessionRowContent
                  quickActionSlots={Number(!props.session.archived) + 1}
                  leading={<ChatAvatar chat={props.session} name={title} className="mr-0.5" />}
                  title={runLabel ?? title}
                  parentTitle={parentTitle}
                  stateLabel={stateLabel}
                  depthLabel={depthLabel}
                  descendantLabel={descendantLabel}
                  mobile={rail.isMobile}
                  summary={props.aggregateStatus}
                  automationWait={automationWait?.kind ?? null}
                  automationWaitLabel={automationWait?.label}
                  // A run is already named by when it ran.
                  relativeTime={rail.isMobile || runLabel ? undefined : relativeTime}
                  jumpKey={jumpKey}
                  creator={creator}
                />
              </Link>
            </HoverCardTrigger>
            <HoverCardContent
              // The narrow rail fills the screen, so there is no room beside it.
              side={rail.isMobile ? "bottom" : "right"}
              collisionPadding={8}
              className="w-80 max-w-[calc(100vw-16px)] p-3.5"
            >
              <SessionRowHoverDetails
                session={props.session}
                title={title}
                descendantCount={hoverDescendantCount}
                descendantCountTruncated={hoverDescendantCountTruncated}
                showCreator={!personalWorkspace}
              />
            </HoverCardContent>
          </HoverCard>
          {hoverDescription ? (
            <span id={hoverDescriptionId} hidden>
              {hoverDescription}
            </span>
          ) : null}
          <RowQuickActions
            session={props.session}
            onPin={props.onPin}
            onArchive={props.onArchive}
          />
          <RowActionsMenu
            session={props.session}
            onRename={rename.startEditing}
            onPin={props.onPin}
            channels={props.channels}
            onMoveToChannel={props.onMoveToChannel}
            onUpdateAttention={props.onUpdateAttention}
            onArchive={props.onArchive}
            onRequestDelete={props.onRequestDelete}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="min-w-40"
        data-session-menu={props.session.id}
        onCloseAutoFocus={(event) => {
          if (!contextPinSelection.current) return;
          // The original trigger is about to be unmounted by the optimistic
          // group move. SessionList restores the corresponding remounted row.
          event.preventDefault();
          contextPinSelection.current = false;
        }}
      >
        {props.onShowLessRuns ? (
          <>
            <ContextMenuItem onSelect={props.onShowLessRuns}>
              <ChevronsDownUpIcon aria-hidden="true" />
              Show less
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        {openToSide ? (
          <>
            <ContextMenuItem onSelect={openToSide}>
              <Columns2Icon className="size-4" />
              Open to the side
              <ContextMenuShortcut>{OPEN_TO_SIDE_KEYS}</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        <ContextMenuItem onSelect={rename.startEditing}>
          <PencilIcon className="size-4" />
          Rename
        </ContextMenuItem>
        {canEditProfile ? (
          <ContextMenuItem onSelect={() => setProfileOpen(true)}>
            <UserRoundPenIcon className="size-4" />
            Edit profile…
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem
          aria-keyshortcuts={copyLinkKeys?.ariaKeys}
          onSelect={() => void chatOps.copyLink(props.session)}
        >
          <LinkIcon className="size-4" />
          Copy link
          {copyLinkKeys ? <ContextMenuShortcut>{copyLinkKeys.label}</ContextMenuShortcut> : null}
        </ContextMenuItem>
        {!props.session.archived ? (
          <>
            <ContextMenuItem
              aria-keyshortcuts={pinKeys?.ariaKeys}
              onSelect={() => {
                contextPinSelection.current = true;
                void props.onPin(props.session, !props.session.pinned, "row");
              }}
            >
              <PinIcon className={props.session.pinned ? "size-4 fill-current" : "size-4"} />
              {props.session.pinned ? "Unpin" : "Pin"}
              {pinKeys ? <ContextMenuShortcut>{pinKeys.label}</ContextMenuShortcut> : null}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() =>
                void props.onUpdateAttention(props.session, { unread: !props.session.unread })
              }
            >
              {props.session.unread ? (
                <MailOpenIcon className="size-4" />
              ) : (
                <MailIcon className="size-4" />
              )}
              {props.session.unread ? "Mark as read" : "Mark as unread"}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() =>
                void props.onUpdateAttention(props.session, {
                  activelyWorking: !props.session.activelyWorking,
                })
              }
            >
              <ActiveWorkMark className="size-4" />
              {props.session.activelyWorking ? "Stop actively working" : "Mark as actively working"}
            </ContextMenuItem>
          </>
        ) : null}
        {rowArchiveLabel(context, props.session, archiveTarget) ? (
          <ContextMenuItem onSelect={() => void props.onArchive(archiveTarget, true)}>
            <ArchiveIcon className="size-4" />
            {rowArchiveLabel(context, props.session, archiveTarget)}
          </ContextMenuItem>
        ) : null}
        {props.session.parentSessionId === null && props.session.archived ? (
          <ContextMenuItem
            variant="destructive"
            onSelect={() => props.onRequestDelete(props.session)}
          >
            <Trash2Icon className="size-4" />
            Delete chat
          </ContextMenuItem>
        ) : null}
        {props.channels.length > 0 &&
        props.session.parentSessionId === null &&
        !props.session.archived ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuLabel>Move to project</ContextMenuLabel>
            {[{ id: null, name: "Default" }, ...props.channels].map((channel) => {
              const current = props.session.channelId === channel.id;
              return (
                <ContextMenuItem
                  key={channel.id ?? "default"}
                  aria-current={current ? "true" : undefined}
                  onSelect={() => {
                    if (current) return;
                    contextPinSelection.current = true;
                    void props.onMoveToChannel(props.session, channel.id, "row");
                  }}
                >
                  {channel.id === null ? (
                    <FolderIcon aria-hidden="true" />
                  ) : (
                    <ProjectGlyph project={channel} className="size-4" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                  <DropdownMenuCheck checked={current} />
                </ContextMenuItem>
              );
            })}
          </>
        ) : null}
      </ContextMenuContent>
      {context.updateSessionProfile && profileOpen ? (
        <SessionProfileEditorDialog
          session={props.session}
          update={context.updateSessionProfile}
          open={profileOpen}
          onOpenChange={setProfileOpen}
        />
      ) : null}
    </ContextMenu>
  );
}

function sessionDescendantLabel(session: Session): string | null {
  const stats = session.treeStats;
  if (!stats || stats.totalDescendants === 0) return null;
  const live = stats.runningDescendants + stats.queuedDescendants;
  const total = sessionDescendantCountText(stats.totalDescendants, stats.truncated);
  if (stats.attentionDescendants > 0) {
    const waiting = stats.attentionSince ? formatWaitingSince(stats.attentionSince) : "";
    return `${stats.attentionDescendants} need you${waiting ? ` for ${waiting}` : ""} · ${total} total`;
  }
  if (live > 0) return `${live} active · ${total} total`;
  return `${total} session${stats.totalDescendants === 1 && !stats.truncated ? "" : "s"}`;
}

/**
 * What archive acts on for a row: a top-level session itself, a spawned one
 * its workstream's root (archive belongs to the whole workstream). The root
 * is the loaded one when known; otherwise the row, resolved on archive.
 */
function useWorkstreamArchiveTarget(session: Session): Session {
  const roots = useContext(WorkstreamRootsContext);
  return session.parentSessionId === null
    ? session
    : (roots?.get(session.rootSessionId) ?? session);
}

/** "Archive" (or "Archive workstream" on a spawned row) where allowed, otherwise null. */
function rowArchiveLabel(
  context: Parameters<typeof archiveActionLabel>[0],
  session: Session,
  target: Session,
): string | null {
  const label = archiveActionLabel(context, target);
  if (label === null || session.parentSessionId === null) return label;
  return `${label} workstream`;
}

/**
 * The two common row actions stay one click away on desktop, over the row's
 * time and status. Keyboard focus reveals the same controls as hover;
 * right-click still opens the complete context menu owned by SessionRow.
 */
export function RowQuickActions({
  session,
  onPin,
  onArchive,
}: {
  session: Session;
  onPin: PinFn;
  onArchive: ArchiveFn;
}) {
  const archiveContext = useAppContext();
  const target = useWorkstreamArchiveTarget(session);
  const canPin = !session.archived;
  const archiveLabel = rowArchiveLabel(archiveContext, session, target);

  return (
    <div className={RAIL_ROW_QUICK_ACTIONS_CLASS} data-session-quick-actions={session.id}>
      {canPin ? (
        <RailRowQuickAction
          label={session.pinned ? "Unpin session" : "Pin session"}
          tooltip={session.pinned ? "Unpin" : "Pin"}
          data-session-actions={session.id}
          data-session-actions-mode="quick"
          onActivate={() => void onPin(session, !session.pinned, "actions")}
        >
          <PinIcon className={session.pinned ? "size-3.5 fill-current" : "size-3.5"} />
        </RailRowQuickAction>
      ) : null}
      {archiveLabel ? (
        <RailRowQuickAction
          label={session.parentSessionId !== null ? archiveLabel : "Archive session"}
          tooltip={archiveLabel}
          data-session-actions={session.id}
          data-session-actions-mode="quick"
          data-session-action="archive"
          onActivate={() => void onArchive(target, true, "actions")}
        >
          <ArchiveIcon className="size-3.5" />
        </RailRowQuickAction>
      ) : null}
    </div>
  );
}

/**
 * Touch and other coarse pointers have no dependable hover or right-click, so
 * they retain the complete overflow menu as an always-visible fallback.
 */
function RowActionsMenu({
  session,
  onRename,
  onPin,
  channels,
  onMoveToChannel,
  onUpdateAttention,
  onArchive,
  onRequestDelete,
}: {
  session: Session;
  onRename: () => void;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
}) {
  const archiveContext = useAppContext();
  const archiveTarget = useWorkstreamArchiveTarget(session);
  const remountSelection = useRef(false);
  const chatOps = useChatOperations();
  const copyLinkKeys = useActionShortcut("chat.copyLink");
  const pinKeys = useActionShortcut("chat.pin");
  const openToSide = useOpenToSide(session);
  // Filing is a root-session concept: the rail groups a whole tree by its
  // root's channel, so children offer no move affordance.
  const canMove = channels.length > 0 && session.parentSessionId === null && !session.archived;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Actions for ${sessionDisplayTitle(session)}`}
          data-session-actions={session.id}
          data-session-actions-mode="overflow"
          onClick={(event) => event.stopPropagation()}
          className={RAIL_ROW_OVERFLOW_TRIGGER_CLASS}
        >
          <EllipsisIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-40"
        data-session-menu={session.id}
        onClick={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          if (!remountSelection.current) return;
          // The optimistic projection remounts the trigger under another
          // SessionGroup; the list-level focus owner targets that new node.
          event.preventDefault();
          remountSelection.current = false;
        }}
      >
        {openToSide ? (
          <>
            <DropdownMenuItem onSelect={openToSide} onClick={(event) => event.stopPropagation()}>
              <Columns2Icon className="size-4" />
              Open to the side
              <DropdownMenuShortcut>{OPEN_TO_SIDE_KEYS}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem
          onSelect={onRename}
          // The menu item lives inside the row; stop the synthetic click from
          // activating the session link.
          onClick={(event) => event.stopPropagation()}
        >
          <PencilIcon className="size-4" />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem
          aria-keyshortcuts={copyLinkKeys?.ariaKeys}
          onSelect={() => void chatOps.copyLink(session)}
          onClick={(event) => event.stopPropagation()}
        >
          <LinkIcon className="size-4" />
          Copy link
          {copyLinkKeys ? <DropdownMenuShortcut>{copyLinkKeys.label}</DropdownMenuShortcut> : null}
        </DropdownMenuItem>
        {!session.archived ? (
          <>
            <DropdownMenuItem
              aria-keyshortcuts={pinKeys?.ariaKeys}
              onSelect={() => {
                remountSelection.current = true;
                void onPin(session, !session.pinned, "actions");
              }}
              onClick={(event) => event.stopPropagation()}
            >
              <PinIcon className={session.pinned ? "size-4 fill-current" : "size-4"} />
              {session.pinned ? "Unpin" : "Pin"}
              {pinKeys ? <DropdownMenuShortcut>{pinKeys.label}</DropdownMenuShortcut> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => void onUpdateAttention(session, { unread: !session.unread })}
              onClick={(event) => event.stopPropagation()}
            >
              {session.unread ? (
                <MailOpenIcon className="size-4" />
              ) : (
                <MailIcon className="size-4" />
              )}
              {session.unread ? "Mark as read" : "Mark as unread"}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void onUpdateAttention(session, { activelyWorking: !session.activelyWorking })
              }
              onClick={(event) => event.stopPropagation()}
            >
              <ActiveWorkMark className="size-4" />
              {session.activelyWorking ? "Stop actively working" : "Mark as actively working"}
            </DropdownMenuItem>
          </>
        ) : null}
        {rowArchiveLabel(archiveContext, session, archiveTarget) ? (
          <DropdownMenuItem
            onSelect={() => void onArchive(archiveTarget, true)}
            onClick={(event) => event.stopPropagation()}
          >
            <ArchiveIcon className="size-4" />
            {rowArchiveLabel(archiveContext, session, archiveTarget)}
          </DropdownMenuItem>
        ) : null}
        {session.parentSessionId === null && session.archived ? (
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => onRequestDelete(session)}
            onClick={(event) => event.stopPropagation()}
          >
            <Trash2Icon className="size-4" />
            Delete chat
          </DropdownMenuItem>
        ) : null}
        {canMove ? (
          // Flat section, deliberately not a Radix submenu: the Sub primitives
          // are otherwise unused in the shell graph and pulling them in
          // re-clusters ~470 KB of shared chunks into the startup bundle.
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Move to project</DropdownMenuLabel>
            {[{ id: null, name: "Default" }, ...channels].map((channel) => {
              const current = session.channelId === channel.id;
              return (
                <DropdownMenuItem
                  key={channel.id ?? "default"}
                  aria-current={current ? "true" : undefined}
                  onSelect={() => {
                    if (current) return;
                    remountSelection.current = true;
                    void onMoveToChannel(session, channel.id, "actions");
                  }}
                  onClick={(event) => event.stopPropagation()}
                >
                  {channel.id === null ? (
                    <FolderIcon aria-hidden="true" />
                  ) : (
                    <ProjectGlyph project={channel} className="size-4" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                  <DropdownMenuCheck checked={current} />
                </DropdownMenuItem>
              );
            })}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Where the list's rows are: the list, then the Apps section when it shows. */
function sessionRowRoots(list: HTMLElement | null, apps: HTMLElement | null): HTMLElement[] {
  return [list, apps].filter((root): root is HTMLElement => root !== null);
}

/** How many apps the Apps section shows before Show more. */
const APPS_SECTION_ROWS = 5;

/** An app row with a chat that needs the person, for the Apps section's Needs you. */
function appNeedsYou(node: SessionTreeNode): boolean {
  return filterNeedsYou([node.session]).length > 0 || node.children.some(appNeedsYou);
}

function EmptySessions({ archived = false }: { archived?: boolean | undefined }) {
  return (
    <div className="mt-2 grid gap-2 rounded-og-lg border border-dashed border-og-border px-3 py-4 text-center">
      <p className="text-xs text-og-fg-muted">
        {archived ? "No archived sessions" : "No sessions yet"}
      </p>
      {!archived ? (
        <Button asChild size="sm" className="mx-auto">
          <NewSessionLink>
            <PlusIcon className="size-3.5" />
            Start your first session
          </NewSessionLink>
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Collapsed-rail stand-in for the list: a Sessions icon carrying a count badge
 * of running sessions; clicking expands the rail to reveal the full list.
 */
export function CollapsedSessionsButton() {
  const windowEvents = useUiEventTarget("window");
  const searchShortcut = useActionShortcut("commandMenu.open");
  const rail = useRail();
  const { workspaceSessionListEvent } = useOpenGeni();
  const hintsAvailable =
    workspaceSessionListEvent?.workspaceId === rail.workspaceId &&
    workspaceSessionListEvent.available;
  const { sessions, loading, error, refresh } = useWorkspaceSessions({
    projection: "summary",
    limit: 50,
    pollIntervalMs: hintsAvailable ? undefined : 15_000,
  });
  useSessionListHintRefresh(refresh, error);
  const runningCount = useMemo(() => groupSessionsForRail(t, sessions).running.length, [sessions]);
  // The collapsed rail can't render the expanded list's loading/error copy, so
  // it mirrors those states: a failed load shows a failed-tone marker + tooltip
  // (expanding reveals the retry), a first load shows a gentle pulse.
  const failed = Boolean(error) && sessions.length === 0;
  const firstLoad = loading && sessions.length === 0;
  const tooltip = failed ? "Session history is unavailable" : "Sessions";
  return (
    <div className="flex flex-1 flex-col items-center gap-1 px-2 pt-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Search sessions"
            aria-keyshortcuts={searchShortcut?.ariaKeys}
            onClick={() => requestCommandMenu(windowEvents)}
            className="text-og-fg-label hover:text-og-fg"
          >
            <SearchIcon className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">
          <TooltipWithKeys label="Search sessions" shortcut={searchShortcut} />
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={
              failed
                ? "Sessions (history unavailable)"
                : `Sessions${runningCount > 0 ? ` (${runningCount} running)` : ""}`
            }
            onClick={() => rail.setCollapsed(false)}
            className="relative text-og-fg-label hover:text-og-fg"
          >
            <MessagesSquareIcon
              className={cn("size-4", firstLoad && "motion-safe:animate-og-tw-pulse")}
            />
            {failed ? (
              <span className="absolute -right-0.5 -top-0.5 flex size-2 rounded-full bg-og-status-failed" />
            ) : runningCount > 0 ? (
              <span className="absolute -right-0.5 -top-0.5 flex min-w-3.5 items-center justify-center rounded-full bg-og-accent-deep px-1 text-og-2xs font-semibold leading-tight text-og-accent-fg">
                {runningCount}
              </span>
            ) : null}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right">{tooltip}</TooltipContent>
      </Tooltip>
    </div>
  );
}

function SessionListSkeleton() {
  const skeletonRows = [
    "session-skeleton-1",
    "session-skeleton-2",
    "session-skeleton-3",
    "session-skeleton-4",
    "session-skeleton-5",
  ];
  return (
    <div className="grid gap-1 px-1 pt-2">
      {skeletonRows.map((rowKey) => (
        <div key={rowKey} className="flex h-8 items-center gap-2 px-1">
          <span className="size-1.5 shrink-0 rounded-full bg-og-surface-3" />
          <span className="h-3 flex-1 animate-og-tw-pulse rounded-og-md bg-og-surface-2" />
        </div>
      ))}
    </div>
  );
}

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

/** Only "still running" (or a box still shutting down) is worth stopping the chat and retrying for. */
export function isStillRunningDeleteRefusal(error: unknown): boolean {
  if (!(error instanceof OpenGeniApiError) || error.status !== 409) return false;
  const code = error.details?.code;
  if (typeof code === "string") {
    return code === "session_delete_active_sessions" || code === "session_delete_live_sandboxes";
  }
  // Servers before structured refusal codes: keep the old behaviour only for the running case.
  return /still running|still shutting down/i.test(error.message);
}
