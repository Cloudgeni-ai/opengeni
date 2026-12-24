// The one settings rail: every settings page the person can use, in three
// sections. "Workspace" lists the current workspace's pages, "Organization"
// the pages of the organization it belongs to, "Your account" the person's own.
// One picker at the top (the main rail's workspace picker) changes workspace or
// organization and keeps the same kind of page. Workspace, organization and
// personal settings all draw this same rail, so a page never moves to another
// rail and the scope of every page is visible.
import { t } from "@opengeni/react/app/lib/console-text";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  BarChart3Icon,
  CircleUserRoundIcon,
  CloudIcon,
  CodeIcon,
  ContainerIcon,
  GaugeIcon,
  GraduationCapIcon,
  KeyRoundIcon,
  LaptopIcon,
  LayersIcon,
  LockKeyholeIcon,
  MonitorIcon,
  PaletteIcon,
  PanelLeftIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  UserRoundCheckIcon,
} from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import {
  ORGANIZATION_SETTINGS_GROUPS,
  ORGANIZATION_SETTINGS_ITEMS,
  organizationSettingsLabel,
} from "./organization-settings-pages";
import { foldAdvancedSettings } from "./settings-advanced";
import { settingsPlace, type SettingsPlace } from "./settings-places";
import {
  settingsHomeLink,
  type SettingsRailItem,
  type SettingsRailSection,
} from "./settings-sidebar";
import type { OrganizationAdminSection } from "@opengeni/react/app/lib/organization-admin";

type SearchOnlyItem = NonNullable<SettingsRailSection["searchOnly"]>[number];
const ORGANIZATION_BILLING_INDEX = ORGANIZATION_SETTINGS_ITEMS.findIndex(
  (item) => item.id === "billing",
);
import {
  interfaceListsDestination,
  interfaceListsOrganizationSection,
  interfaceListsSettingsSection,
} from "@/components/rail/workspace-nav-data";
import { WorkspaceSwitcherMenu } from "@/components/rail/workspace-switcher";
import { insightsTabSearch } from "@/lib/insights-search-keys";
import { thisComputerSettingsAvailable } from "@/lib/this-computer-page";
import { accessContextHasInbox } from "@opengeni/contracts";
import { useAppContext } from "@opengeni/react/app/app-context";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";
import {
  lastSessionMemoryId,
  readLastSessionId,
} from "@opengeni/react/app/lib/last-session-memory";
import { orgLabel } from "@opengeni/react/app/lib/org";
import {
  organizationSettingsAccess,
  resolveOrganizationSettingsSection,
} from "@/lib/organization-settings-access";
import { canManageWorkspaceSettings } from "@opengeni/react/app/lib/permissions";
import { pageBeforeSettings } from "@/lib/settings-return";
import { currentPageReturnTo, returnToSearch } from "@opengeni/react/app/lib/return-to";
import { useOrganizationName } from "@/lib/use-organization-name";
import { useEntraSsoOffered } from "@/lib/use-entra-sso-offered";
import type {
  WorkspaceManagementLocation,
  WorkspaceSettingsSection,
} from "@opengeni/react/app/lib/workspace-management-location";

/** Where in settings the person is: a workspace page, an organization page, or their account. */
export type SettingsLocation = WorkspaceManagementLocation | { kind: "account" };

/** One name, one icon and one description per workspace settings page. */
export const WORKSPACE_SETTINGS_COPY: Record<
  WorkspaceSettingsSection,
  {
    title: string;
    /** Omitted when it would only list what the page shows. */
    description?: (names: { workspace: string; organization: string }) => string;
  }
> = {
  general: {
    title: "General",
  },
  // Who can use this workspace. The organization's own list of everyone in it
  // is Organization > Members; the two never share a name.
  access: {
    title: "Who has access",
    description: ({ workspace, organization }) =>
      `People from ${organization} who can use ${workspace}.`,
  },
  available: {
    title: "What agents can use",
    description: ({ workspace }) =>
      `What agents in ${workspace} can use, who it belongs to and who manages it.`,
  },
  // No subtitle: the Default model row says what a new chat uses and who pays.
  models: {
    title: "Models",
  },
  usage: {
    title: "Usage",
    description: ({ workspace }) => `Your usage and the monthly budget in ${workspace}.`,
  },
  "api-keys": {
    title: "API keys",
    description: () => "Keys that let your own tools start work in this workspace.",
  },
  developer: {
    title: "Developer",
    description: () =>
      "For products built on Opengeni: tell your backend what happens here, and give runs credentials from it.",
  },
  cloud: {
    title: "Cloud identities",
    description: ({ workspace }) =>
      `Agents in ${workspace} work in your AWS, Azure and Google Cloud accounts as these identities, with no keys stored.`,
  },
  learning: {
    title: "Agent learning",
    description: () => "What agents can change on their own, and what waits for your OK.",
  },
  mine: {
    title: "Your logins and plans",
    description: ({ organization }) =>
      `Your own logins, model plans and machines in ${organization}, and the workspaces where each works for your own messages.`,
  },
  preferences: {
    title: "Preferences",
    description: () => "How the app looks and works for you, in every workspace.",
  },
};

const SECTION_ICONS = {
  general: SlidersHorizontalIcon,
  access: UserRoundCheckIcon,
  available: LayersIcon,
  models: SparklesIcon,
  usage: GaugeIcon,
  learning: GraduationCapIcon,
  "api-keys": KeyRoundIcon,
  developer: CodeIcon,
  cloud: CloudIcon,
  mine: CircleUserRoundIcon,
  preferences: PaletteIcon,
} as const;

export const RUNTIME_PAGES = [
  {
    to: "/workspaces/$workspaceId/secrets" as const,
    label: "Secrets",
    icon: LockKeyholeIcon,
  },
  {
    to: "/workspaces/$workspaceId/machines" as const,
    label: "Machines",
    icon: LaptopIcon,
  },
  {
    to: "/workspaces/$workspaceId/rigs" as const,
    label: "Sandbox environments",
    icon: ContainerIcon,
  },
  {
    to: "/workspaces/$workspaceId/this-computer" as const,
    label: "This computer",
    icon: MonitorIcon,
    /** Only inside the desktop app, about the computer it runs on. Listed under You. */
    desktopOnly: true,
  },
] as const;

/** The runtime pages there are: This computer only inside a desktop app that has it. */
export function runtimePages(insideDesktopApp: boolean) {
  return RUNTIME_PAGES.filter((page) => !("desktopOnly" in page) || insideDesktopApp);
}

/**
 * Organization pages the simplified interface leaves out of the rail that the
 * person may still open: search finds them by name (an admin looking for
 * Models), so leaving a page out of the rail never hides it completely.
 */
export function organizationPagesFoundOnlyBySearch(
  simplified: boolean,
  visibleSections: ReadonlySet<string>,
  singleSignOn: boolean,
) {
  if (!simplified) return [];
  return ORGANIZATION_SETTINGS_ITEMS.filter(
    (item) =>
      visibleSections.has(item.id) &&
      !interfaceListsOrganizationSection(simplified, item.id, { singleSignOn }),
  );
}

/** The name of a workspace settings page or dashboard. */
export function workspacePageLabel(location: WorkspaceManagementLocation): string {
  if (location.kind === "settings")
    return WORKSPACE_SETTINGS_COPY[location.section ?? "general"].title;
  if (location.kind === "page") {
    // Insights is the Spend and Activity tabs of Usage.
    if (location.target === "/workspaces/$workspaceId/insights") return "Usage";
    return RUNTIME_PAGES.find((page) => page.to === location.target)?.label ?? "Settings";
  }
  return "Settings";
}

/** Groups set apart by space, only when each has at least two pages. */
function splitIntoGroups(groups: SettingsRailSection["groups"][number]["items"][]) {
  const filled = groups.filter((items) => items.length > 0);
  return filled.every((items) => items.length >= 2)
    ? filled.map((items) => ({ items }))
    : [{ items: filled.flat() }];
}

/** This computer, also under its older Computer use address. */
function isThisComputer(target: string): boolean {
  return (
    target === "/workspaces/$workspaceId/this-computer" ||
    target === "/workspaces/$workspaceId/computer-use"
  );
}

/** The rail id of a destination, unique across the three sections. */
export function settingsRailItemId(location: SettingsLocation): string | null {
  switch (location.kind) {
    case "settings":
      // Your logins and plans and Preferences open through a workspace, but they
      // are the person's own pages.
      return location.section === "mine" || location.section === "preferences"
        ? `account:${location.section}`
        : `workspace:${location.section ?? "general"}`;
    case "page":
      return isThisComputer(location.target)
        ? "account:this-computer"
        : `workspace:${location.target}`;
    case "organization":
      // The organization identity is part of General.
      return location.section
        ? `organization:${location.section === "identity" ? "general" : location.section}`
        : null;
    case "account":
      return "account:security";
  }
}

/**
 * A workspace an organization owner or admin manages without being able to
 * open it: only its General and Access pages.
 */
export type ManagedWorkspaceScope = {
  id: string;
  name: string;
  organizationId: string;
  organizationName: string;
  /** An accessible workspace of the same organization, for its settings. */
  organizationSettingsWorkspaceId?: string | undefined;
};

export type SettingsRail = {
  /** The one picker under the back link; null where there is nothing to switch. */
  picker: ReactNode;
  sections: SettingsRailSection[];
  back: { link: ReactElement; label: string };
  home: ReactElement;
  /** The organization's name, as the rail shows it. */
  organizationName: string | null;
  workspaceName: string | null;
  /** The scope of a location, for the narrow header: "Organization · Acme Robotics". */
  scopeOf: (location: SettingsLocation) => string | undefined;
  /** The current organization page, after hiding pages this person can't use. */
  organizationSection: ReturnType<typeof resolveOrganizationSettingsSection> | null;
  /** Rail rows whose related pages open as tabs (`settings-places.tsx`). */
  places: SettingsPlace[];
};

/** Which settings a page belongs to, as the macOS window bar's trail names them. */
export function settingsWindowBarSection(location: SettingsLocation): string {
  if (location.kind === "organization") return "Organization settings";
  if (
    location.kind === "account" ||
    (location.kind === "settings" &&
      (location.section === "mine" || location.section === "preferences")) ||
    (location.kind === "page" && isThisComputer(location.target))
  ) {
    return "Account settings";
  }
  return "Workspace settings";
}

export function useSettingsRail(input: {
  /** The accessible workspace settings open through; null when there is none. */
  workspaceId: string | null;
  location: SettingsLocation;
  /** The organization's name when the page knows it better than the access grants. */
  organizationName?: string | undefined;
  managedWorkspace?: ManagedWorkspaceScope | undefined;
}): SettingsRail {
  const context = useAppContext();
  const navigate = useNavigate();
  const { simplified, productName } = useSimplifiedInterface();
  const { location, managedWorkspace } = input;
  const workspace = input.workspaceId
    ? (context.workspaces.find((candidate) => candidate.id === input.workspaceId) ?? null)
    : null;
  // The workspace whose organization pages are linked.
  const organizationWorkspaceId = managedWorkspace
    ? (managedWorkspace.organizationSettingsWorkspaceId ?? null)
    : (workspace?.id ?? null);
  const accountId = managedWorkspace?.organizationId || workspace?.accountId || null;
  const access = accountId
    ? organizationSettingsAccess({
        accessContext: context.accessContext,
        clientConfig: context.clientConfig,
        accountId,
      })
    : null;
  // The real name: from the access grant, else (for an admin) the organization overview.
  const knownName = useOrganizationName(accountId ?? "", access?.administrator ?? false);
  // The simplified interface lists Security & data only for an administrator
  // whose organization is offered single sign-on, which lives there (shown
  // when people are managed, as on the page itself).
  const ssoOffered = useEntraSsoOffered(
    accountId,
    simplified &&
      Boolean(
        access?.administrator &&
        access.managedHumanSession &&
        !access.singleUser &&
        access.visibleSections.has("security"),
      ),
  );
  const organizationName =
    input.organizationName ??
    managedWorkspace?.organizationName ??
    knownName ??
    (accountId ? orgLabel(t, accountId, context.accessContext.accountGrants) : null);
  // Models stays named when it refuses someone (members choose models in the
  // composer), so the page and the rail don't jump to another page.
  const organizationSection =
    access && location.kind === "organization"
      ? location.section === "models"
        ? "models"
        : resolveOrganizationSettingsSection(location.section, access.visibleSections)
      : null;

  function openWorkspace(nextWorkspaceId: string) {
    context.resetSessionView();
    switch (location.kind) {
      case "settings": {
        // A Personal workspace has no API keys or Developer page; land on General.
        const nextPersonal = isPersonalWorkspace(
          context.workspaces.find((candidate) => candidate.id === nextWorkspaceId) ?? null,
          context.managedSelfContext,
        );
        const section =
          nextPersonal &&
          (location.section === "api-keys" ||
            location.section === "developer" ||
            location.section === "cloud")
            ? "general"
            : location.section;
        void navigate({
          to: "/workspaces/$workspaceId/settings",
          params: { workspaceId: nextWorkspaceId },
          search: section ? { section } : {},
        });
        return;
      }
      case "page":
        void navigate({ to: location.target, params: { workspaceId: nextWorkspaceId } });
        return;
      case "organization":
        void navigate({
          to: "/workspaces/$workspaceId/organization",
          params: { workspaceId: nextWorkspaceId },
          search: organizationSection ? { section: organizationSection } : {},
        });
        return;
      case "account":
        void navigate({
          to: "/workspaces/$workspaceId/settings",
          params: { workspaceId: nextWorkspaceId },
        });
    }
  }

  const workspaceName = managedWorkspace?.name ?? workspace?.name ?? null;
  // This page, as the return target of pages the rail opens outside settings'
  // own URLs (Your account, New workspace).
  const hereLabel =
    location.kind === "organization"
      ? `${organizationName ?? "Organization"} · ${organizationSettingsLabel(organizationSection ?? "general")}`
      : location.kind === "account"
        ? "Account"
        : `${workspaceName ?? "Workspace"} · ${workspacePageLabel(location)}`;
  const here = location.kind === "account" ? undefined : currentPageReturnTo(hereLabel);

  // The same picker as the main rail: switching workspace or organization keeps
  // the same kind of settings page. A workspace managed without access has none.
  const picker =
    workspace && !managedWorkspace ? (
      <WorkspaceSwitcherMenu
        workspaceId={workspace.id}
        collapsed={false}
        align="start"
        onSelect={openWorkspace}
        className="w-full"
      />
    ) : null;

  const personal = isPersonalWorkspace(workspace, context.managedSelfContext);
  const sections: SettingsRailSection[] = [];
  const places: SettingsPlace[] = [];
  const insideDesktopApp = thisComputerSettingsAvailable();
  const anchor = organizationWorkspaceId;
  const organizationLink = (section: OrganizationAdminSection, label: string) =>
    anchor ? (
      <Link
        to="/workspaces/$workspaceId/organization"
        params={{ workspaceId: anchor }}
        search={{ section }}
        aria-label={`${label}, ${organizationName ?? "organization"} organization settings`}
      />
    ) : null;
  const organizationTab = (section: OrganizationAdminSection, label: string) => {
    const link =
      access?.visibleSections.has(section) &&
      interfaceListsOrganizationSection(simplified, section, { singleSignOn: ssoOffered })
        ? organizationLink(section, label)
        : null;
    const item = ORGANIZATION_SETTINGS_ITEMS.find((each) => each.id === section);
    // As a tab of What agents can use, search names Shared by what it is.
    const searchLabel = section === "shared" ? "Shared by the organization" : item?.label;
    return link && item
      ? { id: `organization:${section}`, label, searchLabel, icon: item.icon, link }
      : null;
  };
  /** A place's row in the rail; its other tabs stay findable in settings search. */
  const placeRow = (place: SettingsPlace | null, scope: string, searchOnly: SearchOnlyItem[]) => {
    if (!place) return [];
    places.push(place);
    for (const tab of place.tabs.slice(1)) {
      searchOnly.push({
        id: tab.id,
        label: tab.searchLabel ?? tab.label,
        ...(tab.searchKeywords ? { keywords: tab.searchKeywords } : {}),
        icon: tab.icon,
        link: tab.link,
        location: `${scope} · ${place.label}`,
      });
    }
    return [{ id: place.id, label: place.label, icon: place.icon, link: place.tabs[0]!.link }];
  };

  if (managedWorkspace) {
    sections.push({
      id: "workspace",
      label: "Workspace",
      meta: `${managedWorkspace.name} · Organization management`,
      groups: [
        {
          items: (["general", "access"] as const).map((section) => ({
            id: `workspace:${section}`,
            label: WORKSPACE_SETTINGS_COPY[section].title,
            icon: SECTION_ICONS[section],
            link: (
              <Link
                to="/workspaces/$workspaceId/settings"
                params={{ workspaceId: managedWorkspace.id }}
                search={{ section }}
              />
            ),
          })),
        },
      ],
    });
  } else if (workspace) {
    const workspaceId = workspace.id;
    const canReadInsights = canManageWorkspaceSettings(
      context.accessContext,
      workspace,
      context.managedSelfContext,
    );
    // Nobody administers a Personal workspace, so its API keys and Developer
    // pages could only say they aren't available. Budgets apply to shared
    // workspaces only, so a Personal workspace has no Your usage either.
    // Cloud identities are for workspace admins only (canReadInsights).
    const lists = (section: WorkspaceSettingsSection) =>
      interfaceListsSettingsSection(simplified, section) &&
      (section !== "cloud" || canReadInsights) &&
      (!personal ||
        (section !== "api-keys" &&
          section !== "developer" &&
          section !== "usage" &&
          section !== "cloud"));
    const settingsTab = (section: WorkspaceSettingsSection, label?: string) =>
      lists(section)
        ? {
            id: `workspace:${section}`,
            label: label ?? WORKSPACE_SETTINGS_COPY[section].title,
            icon: SECTION_ICONS[section],
            link: (
              <Link
                to="/workspaces/$workspaceId/settings"
                params={{ workspaceId }}
                search={{ section }}
              />
            ),
          }
        : null;
    const insights = "/workspaces/$workspaceId/insights" as const;
    const listsInsights = canReadInsights && interfaceListsDestination(simplified, insights);
    // Only Insights' own selection carries over; other pages use some of the same keys.
    const onInsights = location.kind === "page" && location.target === insights;
    const runtimeTab = (page: (typeof RUNTIME_PAGES)[number]) =>
      interfaceListsDestination(simplified, page.to)
        ? {
            id: `workspace:${page.to}`,
            label: page.label,
            icon: page.icon,
            link: <Link to={page.to} params={{ workspaceId }} />,
          }
        : null;
    const [secretsPage, machinesPage, rigsPage] = RUNTIME_PAGES;
    const searchOnly: SearchOnlyItem[] = [];
    const row = (section: WorkspaceSettingsSection) => {
      const tab = settingsTab(section);
      return tab ? [tab] : [];
    };
    const usageTab = settingsTab("usage", "Your usage");
    const ownItems = [
      ...row("general"),
      ...row("access"),
      ...placeRow(
        // Spend leads, so the Usage row opens it; Your usage (a person's limit
        // and the budget) stays a tab, and section=usage links still open it.
        // Members can't open Insights, so for them Your usage leads.
        settingsPlace("Usage", SECTION_ICONS.usage, [
          listsInsights && {
            id: `workspace:${insights}`,
            label: "Spend",
            searchLabel: "Spend",
            icon: BarChart3Icon,
            // Spend and Activity keep the period, filters and back link on screen.
            link: (
              <Link
                to={insights}
                params={{ workspaceId }}
                search={(current: Record<string, unknown>) =>
                  insightsTabSearch(onInsights ? current : {}, null)
                }
              />
            ),
          },
          listsInsights && {
            id: `workspace:${insights}?view=activity`,
            label: "Activity",
            icon: ActivityIcon,
            link: (
              <Link
                to={insights}
                params={{ workspaceId }}
                search={(current: Record<string, unknown>) =>
                  insightsTabSearch(onInsights ? current : {}, "activity")
                }
              />
            ),
          },
          // Behind Spend, "spend" and "cost" find the Usage row, not Your usage.
          listsInsights
            ? usageTab && {
                ...usageTab,
                searchKeywords: ["budget", "limit", "monthly", "your usage"],
              }
            : usageTab,
        ]),
        "Workspace",
        searchOnly,
      ),
      ...placeRow(
        settingsPlace("What agents can use", SECTION_ICONS.available, [
          settingsTab("available", "This workspace"),
          organizationTab("shared", "Organization"),
        ]),
        "Workspace",
        searchOnly,
      ),
      ...row("learning"),
      ...placeRow(
        settingsPlace("Developer", SECTION_ICONS.developer, [
          settingsTab("developer"),
          settingsTab("api-keys"),
        ]),
        "Workspace",
        searchOnly,
      ),
    ];
    const runtimeItems = [
      ...[runtimeTab(secretsPage)].filter((tab) => tab !== null),
      ...row("cloud"),
      ...placeRow(
        settingsPlace("Machines", machinesPage.icon, [
          runtimeTab(machinesPage),
          runtimeTab(rigsPage),
        ]),
        "Workspace",
        searchOnly,
      ),
    ];
    sections.push({
      id: "workspace",
      // The picker names the workspace; the header only names the scope.
      label: "Workspace",
      // Two groups set apart by space, no labels: the workspace's own settings,
      // then the runtime it runs on.
      groups: splitIntoGroups([ownItems, runtimeItems]),
      searchOnly,
    });
  }

  if (accountId && organizationName && access) {
    const searchOnly: SearchOnlyItem[] = [];
    const organizationItems = (ids: readonly OrganizationAdminSection[]) =>
      ids.flatMap((id) => {
        if (id === "billing") {
          return placeRow(
            settingsPlace(
              "Billing",
              ORGANIZATION_SETTINGS_ITEMS[ORGANIZATION_BILLING_INDEX]!.icon,
              [organizationTab("billing", "Billing"), organizationTab("insights", "Usage")],
            ),
            "Organization",
            searchOnly,
          );
        }
        const item = ORGANIZATION_SETTINGS_ITEMS.find((each) => each.id === id);
        const link = item ? organizationTab(id, item.label)?.link : null;
        return item && link
          ? [{ id: `organization:${id}`, label: item.label, icon: item.icon, link }]
          : [];
      });
    // Shared is a tab of the workspace's What agents can use. Without that place
    // (a workspace managed without access) it keeps a row of its own.
    const sharedPlaced = places.some((place) =>
      place.tabs.some((tab) => tab.id === "organization:shared"),
    );
    const organizationGroups = sharedPlaced
      ? ORGANIZATION_SETTINGS_GROUPS
      : ORGANIZATION_SETTINGS_GROUPS.map((group) =>
          group.flatMap((id) =>
            id === "integrations" ? (["integrations", "shared"] as const) : [id],
          ),
        );
    for (const item of organizationPagesFoundOnlyBySearch(
      simplified,
      access.visibleSections,
      ssoOffered,
    )) {
      const link = organizationLink(item.id as OrganizationAdminSection, item.label);
      if (link)
        searchOnly.push({
          id: `organization:${item.id}`,
          // As in the full rail, search names Shared by what it is.
          label: item.id === "shared" ? "Shared by the organization" : item.label,
          icon: item.icon,
          link,
          location: "Organization",
        });
    }
    sections.push({
      id: "organization",
      label: "Organization",
      // Without a picker (a workspace managed without access), or without a
      // workspace to open its pages through, the header names it.
      ...(picker && anchor ? {} : { meta: organizationName }),
      // Two groups set apart by space: the organization and its people, then
      // what it provides and pays for. A short list (a member's two pages)
      // stays one group rather than two lone rows.
      groups: anchor
        ? splitIntoGroups(organizationGroups.map((group) => organizationItems(group)))
        : [],
      searchOnly,
    });
  }

  // You: the person's own pages. Account opens outside workspace settings; its
  // back link returns here. Preferences, This computer and Your logins and
  // plans open through this workspace.
  const ownWorkspaceId = managedWorkspace ? null : (workspace?.id ?? null);
  const managedSession = context.clientConfig.auth.mode === "managedSession";
  const youItems: SettingsRailItem[] = [
    ...(managedSession
      ? [
          {
            id: "account:security",
            label: "Account",
            icon: ShieldCheckIcon,
            link: <Link to="/settings/security" search={returnToSearch(here)} />,
          },
        ]
      : []),
    ...(ownWorkspaceId
      ? [
          {
            id: "account:preferences",
            label: WORKSPACE_SETTINGS_COPY.preferences.title,
            icon: SECTION_ICONS.preferences,
            link: (
              <Link
                to="/workspaces/$workspaceId/settings"
                params={{ workspaceId: ownWorkspaceId }}
                search={{ section: "preferences" }}
              />
            ),
            // Preferences shows Inbox settings only to someone with an Inbox.
            ...(accessContextHasInbox(context.accessContext) ? {} : { withoutTopics: ["Inbox"] }),
          },
        ]
      : []),
    ...(ownWorkspaceId && insideDesktopApp
      ? [
          {
            id: "account:this-computer",
            label: "This computer",
            icon: MonitorIcon,
            link: (
              <Link
                to="/workspaces/$workspaceId/this-computer"
                params={{ workspaceId: ownWorkspaceId }}
              />
            ),
          },
        ]
      : []),
    ...(managedSession && ownWorkspaceId && interfaceListsSettingsSection(simplified, "mine")
      ? [
          {
            id: "account:mine",
            label: WORKSPACE_SETTINGS_COPY.mine.title,
            icon: SECTION_ICONS.mine,
            link: (
              <Link
                to="/workspaces/$workspaceId/settings"
                params={{ workspaceId: ownWorkspaceId }}
                search={{ section: "mine" }}
              />
            ),
          },
        ]
      : []),
  ];
  if (youItems.length > 0 || ownWorkspaceId) {
    sections.push({
      id: "account",
      label: "You",
      groups: youItems.length > 0 ? [{ items: youItems }] : [],
      // The Sidebar page (docs/sidebar-layout.md) opens from Preferences and the
      // account menu; search finds it here too.
      ...(ownWorkspaceId
        ? {
            searchOnly: [
              {
                id: "workspace:/workspaces/$workspaceId/sidebar",
                label: "Sidebar",
                icon: PanelLeftIcon,
                link: (
                  <Link
                    to="/workspaces/$workspaceId/sidebar"
                    params={{ workspaceId: ownWorkspaceId }}
                  />
                ),
                keywords: ["customize sidebar", "navigation", "links", "groups", "rail", "menu"],
                location: "You · Preferences",
              },
            ],
          }
        : {}),
    });
  }

  // Leaving settings returns to the page settings were opened from. Opened
  // directly, or after switching workspace here, it goes to the session last
  // open in the workspace in this tab, otherwise a new session.
  const sessionsWorkspaceId = managedWorkspace
    ? (managedWorkspace.organizationSettingsWorkspaceId ?? null)
    : (workspace?.id ?? null);
  const lastSessionId = sessionsWorkspaceId
    ? readLastSessionId(lastSessionMemoryId(context.accessContext.subjectId, sessionsWorkspaceId))
    : null;
  const before = pageBeforeSettings(
    context.accessContext.subjectId,
    sessionsWorkspaceId ?? undefined,
  );
  const back = before
    ? { label: before.label, link: <Link {...before.target} /> }
    : sessionsWorkspaceId
      ? {
          label: "Back to sessions",
          link: lastSessionId ? (
            <Link
              to="/workspaces/$workspaceId/sessions/$sessionId"
              params={{ workspaceId: sessionsWorkspaceId, sessionId: lastSessionId }}
              state={{ restoredSessionId: lastSessionId }}
            />
          ) : (
            <Link
              to="/workspaces/$workspaceId/sessions"
              params={{ workspaceId: sessionsWorkspaceId }}
            />
          ),
        }
      : { label: `Back to ${productName}`, link: <Link to="/" /> };

  // Rarely used pages sit under one collapsed Advanced at the end, the same
  // for everyone (settings-advanced.ts).
  const railSections = foldAdvancedSettings(sections);

  return {
    picker,
    sections: railSections,
    places,
    back,
    home: settingsHomeLink(sessionsWorkspaceId ?? undefined),
    organizationName,
    workspaceName,
    organizationSection,
    scopeOf: (at) => {
      if (at.kind === "account") return "You";
      if (at.kind === "settings" && at.section === "mine") {
        return organizationName ? `You · ${organizationName}` : "You";
      }
      if (
        (at.kind === "settings" && at.section === "preferences") ||
        (at.kind === "page" && isThisComputer(at.target))
      ) {
        return "You";
      }
      if (at.kind === "organization") {
        return organizationName ? `Organization · ${organizationName}` : "Organization";
      }
      if (!workspaceName) return "Workspace";
      // A Personal workspace is usually named just that: say it once.
      if (personal && workspaceName === "Personal workspace") return workspaceName;
      return `${personal ? "Personal workspace" : "Workspace"} · ${workspaceName}`;
    },
  };
}
