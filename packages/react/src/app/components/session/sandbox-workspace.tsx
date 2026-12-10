// Thin app adapter over the embeddable `<SandboxWorkspace>` from @opengeni/react.
//
// The dock "brain" (capability negotiation, capture-backed cold reads, tab
// construction, machine chip) lives in the package now — apps/web consumes it
// through the exact public surface an external embedder uses.
// This adapter only supplies the two app-specific things the package can't know:
//   1. the sonner-backed notification sink (the package has no toast dependency);
//   2. app-injected extra tabs (Run / Debug) passed as leading/trailing tabs.
import {
  SandboxWorkspace,
  type WorkbenchPullRequest,
  type WorkspaceNotification,
  type WorkspaceTab,
} from "../../..";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "../../lib/toast";
import { useAppContext } from "../../app-context";
import {
  readSessionDockCollapsed,
  readSessionDockNavigation,
  sessionDockLayoutStorageId,
  updateSessionDockNavigation,
  writeSessionDockCollapsed,
} from "../../lib/session-dock-preferences";
import { hasWorkspacePermission } from "../../lib/permissions";
import type { SessionEvent } from "../../types";

const useClientLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

function notify(notification: WorkspaceNotification) {
  if (notification.kind === "error") {
    toast.error(notification.message);
  } else {
    toast(notification.message);
  }
}

/**
 * The session workspace dock as apps/web mounts it: the package workbench
 * (Changes | Files | Terminal | Desktop + machine chip) with the app's Run and
 * Debug tabs injected around it, and errors routed to sonner.
 */
export function SessionWorkspace(props: {
  workspaceId: string;
  sessionId: string;
  preferenceOwnerId: string;
  events: SessionEvent[];
  primary: ReactNode;
  /** App tabs shown before the workbench tabs (e.g. Run). */
  leadingTabs?: WorkspaceTab[] | undefined;
  /** App tabs shown after the workbench tabs (e.g. Debug). */
  trailingTabs?: WorkspaceTab[] | undefined;
  /** The landing tab id (the app defaults to its Run tab). */
  initialTab?: string | undefined;
  openTabRequest?: { tab: string; requestId: number } | null | undefined;
  /** One tool at a time from a list (the calm workbench); see `SandboxWorkspace`. */
  launcher?: boolean | undefined;
  toolShortcut?: ((toolId: string) => string | undefined) | undefined;
  toolRequest?: { toolId: string; requestId: number } | null | undefined;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  mobileLeadingControl?: ReactNode | undefined;
  /** The chat's open pull request, if any (from its Linked items). */
  pullRequest?: WorkbenchPullRequest | null | undefined;
  /** Ask the agent to open a pull request for the changes. */
  onOpenPullRequest?: (() => void) | undefined;
  openFileRequest?:
    | {
        path: string;
        line?: number | null | undefined;
        requestId: number;
      }
    | null
    | undefined;
}) {
  const { accessContext } = useAppContext();
  // Viewer/Member roles lack enrollments:read; never poll a fleet they cannot read.
  const machinesEnabled = hasWorkspacePermission(
    accessContext,
    props.workspaceId,
    "enrollments:read",
  );
  const layoutStorageId = sessionDockLayoutStorageId(props.preferenceOwnerId, props.sessionId);
  const navigation = useMemo(() => readSessionDockNavigation(layoutStorageId), [layoutStorageId]);
  const initialTab = navigation.activeTab ?? props.initialTab;
  const rememberNavigation = useCallback(
    (patch: Parameters<typeof updateSessionDockNavigation>[1]) =>
      updateSessionDockNavigation(layoutStorageId, patch),
    [layoutStorageId],
  );
  const rememberActiveTab = useCallback(
    (activeTab: string) => rememberNavigation({ activeTab }),
    [rememberNavigation],
  );
  // Closing the last tab is a choice too: the next visit opens empty.
  const forgetActiveTab = useCallback(
    () => rememberNavigation({ activeTab: null }),
    [rememberNavigation],
  );
  const rememberFilePath = useCallback(
    (filePath: string | null) => rememberNavigation({ filePath }),
    [rememberNavigation],
  );
  const rememberBrowserSession = useCallback(
    (browserSessionId: string | null) => rememberNavigation({ browserSessionId }),
    [rememberNavigation],
  );
  const rememberDesktopSession = useCallback(
    (desktopSessionId: string | null) => rememberNavigation({ desktopSessionId }),
    [rememberNavigation],
  );
  const [restoredStorageId, setRestoredStorageId] = useState<string | null>(null);
  const collapsedRef = useRef(props.collapsed);
  const onCollapsedChangeRef = useRef(props.onCollapsedChange);
  collapsedRef.current = props.collapsed;
  onCollapsedChangeRef.current = props.onCollapsedChange;
  const effectiveCollapsed =
    restoredStorageId === layoutStorageId
      ? props.collapsed
      : (readSessionDockCollapsed(layoutStorageId) ?? true);

  // Restore before paint, then let the existing controlled state remain the
  // single source of truth for the header toggle and mobile overlay.
  useClientLayoutEffect(() => {
    const restored = readSessionDockCollapsed(layoutStorageId) ?? true;
    setRestoredStorageId(layoutStorageId);
    if (restored !== collapsedRef.current) {
      onCollapsedChangeRef.current(restored);
    }
  }, [layoutStorageId]);

  useEffect(() => {
    if (restoredStorageId !== layoutStorageId) return;
    writeSessionDockCollapsed(layoutStorageId, props.collapsed);
  }, [layoutStorageId, props.collapsed, restoredStorageId]);

  return (
    <SandboxWorkspace
      workspaceId={props.workspaceId}
      sessionId={props.sessionId}
      events={props.events}
      primary={props.primary}
      machinesEnabled={machinesEnabled}
      {...(props.leadingTabs ? { leadingTabs: props.leadingTabs } : {})}
      {...(props.trailingTabs ? { trailingTabs: props.trailingTabs } : {})}
      {...(initialTab ? { initialTab } : {})}
      tabVisibility="relevant"
      onActiveTabChange={rememberActiveTab}
      onStripEmptied={forgetActiveTab}
      openTabRequest={props.openTabRequest}
      {...(props.launcher
        ? { launcher: true, toolShortcut: props.toolShortcut, toolRequest: props.toolRequest }
        : {})}
      {...(props.pullRequest ? { pullRequest: props.pullRequest } : {})}
      {...(props.onOpenPullRequest ? { onOpenPullRequest: props.onOpenPullRequest } : {})}
      initialFilePath={navigation.filePath}
      onFilePathChange={rememberFilePath}
      initialBrowserSessionId={navigation.browserSessionId}
      onBrowserSessionIdChange={rememberBrowserSession}
      initialComputerSessionId={navigation.desktopSessionId}
      onComputerSessionIdChange={rememberDesktopSession}
      collapsed={effectiveCollapsed}
      onCollapsedChange={props.onCollapsedChange}
      {...(props.openFileRequest ? { openFileRequest: props.openFileRequest } : {})}
      showCollapseControl
      {...(props.mobileLeadingControl ? { mobileLeadingControl: props.mobileLeadingControl } : {})}
      autoSaveId={layoutStorageId}
      browserExtensionSetupUrl="/browser-extension-setup.html"
      onNotify={notify}
    />
  );
}
