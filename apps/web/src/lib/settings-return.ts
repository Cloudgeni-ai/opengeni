import { offerDesktopSettings } from "@opengeni/react/app/lib/desktop";
import { keepReadingPlace } from "@opengeni/react/app/lib/reading-place";
import { safeInAppPath } from "@opengeni/react/app/lib/return-to";
import { workspaceManagementLocation } from "@opengeni/react/app/lib/workspace-management-location";
import { defaultParseSearch, useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * The page a person opened Settings from. The back link at the top of
 * Settings and the desktop app's Settings shortcut both return to it, however
 * many settings pages were opened since.
 *
 * One entry per person in this tab (sessionStorage), written only when a page
 * outside Settings leads into it, so moving between settings pages, and a
 * reload there, keep it.
 */
/** What the back link and the shortcut navigate to. */
export type SettingsReturnTarget = {
  to: string;
  search: Record<string, unknown>;
  state?: { restoredSessionId: string };
};

type PageLocation = { pathname: string; searchStr: string };

const MEMORY_VERSION = 1;

function memoryKey(subjectId: string): string {
  return `og.settings.return:v${MEMORY_VERSION}:${encodeURIComponent(subjectId)}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** The workspace a path is in ("/workspaces/w1/settings?…" → "w1"). */
export function workspaceIdOfPath(path: string | undefined): string | null {
  const match = /^\/workspaces\/([^/?#]+)/.exec(path ?? "");
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function sessionIdOfPath(path: string): string | null {
  const match = /^\/workspaces\/[^/?#]+\/sessions\/([^/?#]+)\/?(?:\?|$)/.exec(path);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** Workspace, organization or personal settings, any page of them. */
export function isSettingsPath(pathname: string): boolean {
  if (pathname.startsWith("/settings/")) return true;
  const workspaceId = workspaceIdOfPath(pathname);
  return workspaceId !== null && workspaceManagementLocation(pathname, workspaceId) !== null;
}

/** Remembers `from` when the person goes from it into Settings. */
export function rememberPageBeforeSettings(
  subjectId: string,
  from: PageLocation | undefined,
  to: PageLocation,
): void {
  if (!from || !isSettingsPath(to.pathname) || isSettingsPath(from.pathname)) return;
  const path = safeInAppPath(`${from.pathname}${from.searchStr}`);
  const page = path && workspaceIdOfPath(path) ? path : null;
  keepReadingPlace(page ? sessionIdOfPath(page) : null);
  try {
    if (page) storage()?.setItem(memoryKey(subjectId), page);
    else storage()?.removeItem(memoryKey(subjectId));
  } catch {
    // Quota or privacy mode: Back goes to the sessions, as without a memory.
  }
}

/** Mounted around the workspace pages: every page Settings opens from. */
export function useRememberPageBeforeSettings(subjectId: string): void {
  const router = useRouter();
  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ fromLocation, toLocation }) =>
        rememberPageBeforeSettings(subjectId, fromLocation, toLocation),
      ),
    [router, subjectId],
  );
}

/**
 * The page Settings was opened from, or null. With `workspaceId`, only a page
 * of that workspace: after switching workspace inside Settings, leaving goes
 * to the workspace that was chosen.
 */
export function pageBeforeSettings(
  subjectId: string,
  workspaceId?: string,
): { label: string; target: SettingsReturnTarget } | null {
  let path: string | undefined;
  try {
    path = safeInAppPath(storage()?.getItem(memoryKey(subjectId)));
  } catch {
    return null;
  }
  const pathWorkspaceId = workspaceIdOfPath(path);
  if (!path || !pathWorkspaceId) return null;
  if (workspaceId !== undefined && pathWorkspaceId !== workspaceId) return null;
  const url = new URL(path, "https://in-app.invalid");
  if (isSettingsPath(url.pathname)) return null;
  const sessionId = sessionIdOfPath(path);
  return {
    label: /^\/workspaces\/[^/]+\/sessions(?:\/|$)/.test(url.pathname)
      ? "Back to sessions"
      : "Back",
    target: {
      to: url.pathname,
      search: defaultParseSearch(url.search),
      ...(sessionId ? { state: { restoredSessionId: sessionId } } : {}),
    },
  };
}

let leaveSettings: (() => void) | null = null;

/** The settings page on screen says how to leave it, for the desktop shortcut. */
export function useSettingsLeave(leave: () => void): void {
  const latest = useRef(leave);
  useLayoutEffect(() => {
    latest.current = leave;
  });
  useLayoutEffect(() => {
    const offered = () => latest.current();
    leaveSettings = offered;
    return () => {
      if (leaveSettings === offered) leaveSettings = null;
    };
  }, []);
}

/**
 * A dialog, side panel or the command menu is open over the page. The settings
 * menu itself isn't one, nor is a popover, which has the same role.
 */
function dialogOpen(): boolean {
  return [
    ...document.querySelectorAll(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"]',
    ),
  ].some(
    (dialog) =>
      !dialog.matches("[data-settings-menu]") &&
      !dialog.closest("[data-radix-popper-content-wrapper]"),
  );
}

/**
 * The desktop app's Settings shortcut and menu item: opens Settings at `path`,
 * or leaves Settings the way its back link does. With `toggle` false (the
 * window was hidden or behind another app) it only ever shows Settings, on the
 * page already open. An open dialog keeps Settings: it covers the back link
 * too, and what was typed in it would be lost.
 */
export function showOrLeaveSettings(input: {
  /** Where the app is going, and the page still shown while that one loads. */
  pathname: string;
  shownPathname: string | undefined;
  path: string;
  toggle: boolean;
  navigate: (path: string) => void;
  goBack: () => void;
}): void {
  if (!isSettingsPath(input.pathname)) {
    input.navigate(input.path);
    return;
  }
  if (!input.toggle) return;
  if (input.shownPathname !== undefined && !isSettingsPath(input.shownPathname)) {
    // Pressed again before Settings was on screen: stay on the page still shown.
    input.goBack();
    return;
  }
  if (!dialogOpen()) leaveSettings?.();
}

/**
 * Answers the desktop app's Settings shortcut while a workspace page or
 * personal settings is open. On other pages the app opens Settings itself.
 */
export function useDesktopSettingsShortcut(): void {
  const router = useRouter();
  useLayoutEffect(
    () =>
      offerDesktopSettings((path, toggle) =>
        showOrLeaveSettings({
          // Where the router is going, also while that page still loads.
          pathname: router.latestLocation.pathname,
          shownPathname: router.state.resolvedLocation?.pathname,
          path,
          toggle,
          navigate: (to) => router.history.push(to),
          goBack: () => router.history.back(),
        }),
      ),
    [router],
  );
}
