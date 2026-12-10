import { parseOrganizationSection, type OrganizationAdminSection } from "./organization-admin";

/**
 * Workspace settings pages, addressed by `?section=` on `/settings`. Settings
 * hold configuration only: the settings rail also links to the Agents and
 * Insights dashboards and the runtime pages, which open as their own pages.
 * Organization settings (`/organization?section=`) share the same settings
 * rail, under its Organization section.
 */
export type WorkspaceSettingsSection =
  | "general"
  | "access"
  | "models"
  | "usage"
  | "api-keys"
  | "developer"
  | "learning"
  /** Cloud identities: the workspace's own identity in AWS, Azure and Google Cloud. */
  | "cloud"
  /** Available here: what agents in this workspace can use, by owner. */
  | "available"
  /** Your logins and plans: your own logins, plans and machines in the organization. Listed under You. */
  | "mine"
  /** Preferences: your appearance, interface, sidebar and private-chat learning. Listed under You. */
  | "preferences";

/**
 * Older `?section=` values. They keep working: Members is now Access, Danger
 * zone is the last row of General, and Capabilities is its own page.
 */
export type LegacyWorkspaceSettingsSection = "members" | "danger" | "plugins" | "capabilities";

export const WORKSPACE_SETTINGS_SECTIONS: readonly WorkspaceSettingsSection[] = [
  "general",
  "access",
  "models",
  "usage",
  "api-keys",
  "developer",
  "learning",
  "cloud",
  "available",
  "mine",
  "preferences",
];

const WORKSPACE_PAGE_TARGETS = [
  "/workspaces/$workspaceId/insights",
  "/workspaces/$workspaceId/secrets",
  "/workspaces/$workspaceId/rigs",
  "/workspaces/$workspaceId/machines",
  "/workspaces/$workspaceId/this-computer",
  /** @deprecated The older name of This computer, kept for hosts that still route it. */
  "/workspaces/$workspaceId/computer-use",
] as const;
export type WorkspacePageTarget = (typeof WORKSPACE_PAGE_TARGETS)[number];

export type WorkspaceManagementLocation =
  /** `section` is null when the URL asks for the settings list itself. */
  | { kind: "settings"; section: WorkspaceSettingsSection | null }
  | { kind: "page"; target: WorkspacePageTarget }
  /** `section` is null when the URL names no (or an unknown) organization page. */
  | { kind: "organization"; section: OrganizationAdminSection | null };

/** Parses `?section=`, mapping older names to the page that holds them now. */
export function workspaceSettingsSectionFromSearch(
  value: unknown,
): WorkspaceSettingsSection | null {
  if (WORKSPACE_SETTINGS_SECTIONS.includes(value as WorkspaceSettingsSection)) {
    return value as WorkspaceSettingsSection;
  }
  if (value === "members") return "access";
  if (value === "danger") return "general";
  return null;
}

/**
 * Resolve the workspace routes that open in settings mode: the settings rail
 * replaces the main rail. Matching is segment-aware: `/rigs/:rigId` belongs to
 * Sandbox environments, while a future `/rigs-archive` route is not captured.
 */
export function workspaceManagementLocation(
  pathname: string,
  workspaceId: string,
  settingsSection?: unknown,
): WorkspaceManagementLocation | null {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}`;
  if (pathname === `${base}/settings`) {
    return {
      kind: "settings",
      section: workspaceSettingsSectionFromSearch(settingsSection),
    };
  }
  if (pathname === `${base}/organization`) {
    return { kind: "organization", section: parseOrganizationSection(settingsSection) ?? null };
  }

  for (const target of WORKSPACE_PAGE_TARGETS) {
    const targetPath = target.replace("$workspaceId", encodeURIComponent(workspaceId));
    if (pathname === targetPath || pathname.startsWith(`${targetPath}/`)) {
      return { kind: "page", target };
    }
  }
  return null;
}
