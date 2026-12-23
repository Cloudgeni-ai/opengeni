import { Link, useRouterState } from "@tanstack/react-router";
import { MonitorIcon, PaletteIcon, ShieldCheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PrivacyPreferencesSection } from "./privacy-preferences";
import { SettingsShell, settingsHomeLink } from "./settings-sidebar";
import { parseReturnTo, returnToOf, returnToSearch } from "@opengeni/react/app/lib/return-to";
import type { NavigateOptions } from "@tanstack/react-router";
import {
  isSettingsPath,
  pageBeforeSettings,
  useDesktopSettingsShortcut,
  workspaceIdOfPath,
} from "@/lib/settings-return";
import { useOptionalAppContext } from "@opengeni/react/app/app-context";
import { usePersonalSecurityContext } from "@/lib/personal-security-context";
import { thisComputerSettingsAvailable } from "@/lib/this-computer-page";

/**
 * Personal settings: the settings rail's You section. Account works without
 * any workspace access, so it renders before workspace access loads and lists
 * only the person's own pages: Account, and, when opened from a workspace,
 * that workspace's Preferences and This computer. Opened from workspace or
 * organization settings, its back link returns to the page it came from.
 */
export function PersonalSettingsShell({
  email,
  children,
  afterPrivacy,
}: {
  email: string;
  children: ReactNode;
  afterPrivacy?: ReactNode;
}) {
  const context = usePersonalSecurityContext();
  const search = useRouterState({
    select: (state) => state.location.search as Record<string, unknown>,
  });
  const returnTo = returnToOf(parseReturnTo(search));
  const app = useOptionalAppContext();
  useDesktopSettingsShortcut();
  const userId = context?.authSession.user?.id;
  const subjectId = app?.accessContext.subjectId ?? (userId ? `user:${userId}` : null);
  const before = subjectId ? pageBeforeSettings(subjectId) : null;
  const back = returnTo
    ? { label: returnTo.label, link: returnLink(returnTo.path) }
    : before
      ? { label: before.label, link: <Link {...before.target} /> }
      : { label: "Back to Opengeni", link: <Link to="/" /> };
  // The desktop app's Settings shortcut leaves settings altogether, so not to
  // the settings page Account was opened from.
  const leave =
    before?.target ??
    (returnTo && isSettingsPath(new URL(returnTo.path, "https://in-app.invalid").pathname)
      ? { to: "/" }
      : undefined);
  // Preferences and This computer open through the workspace Account was opened
  // from, when it is one the person can open (not one they manage without access).
  const workspaces = app?.workspaces;
  const returnWorkspaceId = workspaceIdOfPath(returnTo?.path);
  // Without the app's workspace list (managed sign-in renders Account before
  // it), the links stay; the workspace's own page checks access.
  const workspaceId =
    returnWorkspaceId &&
    (!workspaces || workspaces.some((workspace) => workspace.id === returnWorkspaceId))
      ? returnWorkspaceId
      : null;
  return (
    <SettingsShell
      label="Settings"
      windowBarSection="Account settings"
      back={back}
      {...(leave ? { leave: leave as NavigateOptions } : {})}
      home={settingsHomeLink()}
      sections={[
        {
          id: "account",
          label: "You",
          meta: email,
          groups: [
            {
              items: [
                {
                  id: "account:security",
                  label: "Account",
                  icon: ShieldCheckIcon,
                  link: <Link to="/settings/security" search={returnToSearch(returnTo)} />,
                },
                ...(workspaceId
                  ? [
                      {
                        id: "account:preferences",
                        label: "Preferences",
                        icon: PaletteIcon,
                        link: (
                          <Link
                            to="/workspaces/$workspaceId/settings"
                            params={{ workspaceId }}
                            search={{ section: "preferences" }}
                          />
                        ),
                      },
                    ]
                  : []),
                ...(workspaceId && thisComputerSettingsAvailable()
                  ? [
                      {
                        id: "account:this-computer",
                        label: "This computer",
                        icon: MonitorIcon,
                        link: (
                          <Link
                            to="/workspaces/$workspaceId/this-computer"
                            params={{ workspaceId }}
                          />
                        ),
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
      ]}
      activeId="account:security"
      currentPage="Account"
      currentScope={`You · ${email}`}
      // The Security page draws its own heading (it is the focus fallback after a dialog).
      page={null}
    >
      {children}
      <PrivacyPreferencesSection analytics={context?.clientConfig.analytics} />
      {afterPrivacy}
    </SettingsShell>
  );
}

/** A router link to an in-app path that carries its own search ("/workspaces/1/settings?section=models"). */
function returnLink(path: string) {
  const url = new URL(path, "https://in-app.invalid");
  return <Link to={url.pathname} search={Object.fromEntries(url.searchParams)} />;
}
