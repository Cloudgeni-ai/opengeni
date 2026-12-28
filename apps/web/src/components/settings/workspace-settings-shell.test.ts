import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import type { WorkspaceManagementLocation } from "./workspace-settings-shell";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const personalWorkspaceId = "22222222-2222-4222-8222-222222222222";
const northwindWorkspaceId = "33333333-3333-4333-8333-333333333333";
const northwindPersonalId = "44444444-4444-4444-8444-444444444444";
const betaWorkspaceId = "55555555-5555-4555-8555-555555555555";
const acme = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const northwind = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const beta = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const navigate = mock((_options: unknown) => undefined);
const resetSessionView = mock(() => undefined);
let workspacePermissions: string[] = [];
let acmeRole: "owner" | "admin" | "member" = "owner";
let routerSearch: Record<string, unknown> = {};
/** The search on screen when a link with a search function is followed. */
let linkCurrentSearch: Record<string, unknown> = {};

function workspace(id: string, accountId: string, name: string, kind = "shared") {
  return { id, accountId, name, kind, inferenceControl: { state: "active" } };
}
const workspaces = [
  workspace(workspaceId, acme, "Design preview"),
  workspace(personalWorkspaceId, acme, "Personal workspace", "personal"),
  workspace(northwindPersonalId, northwind, "Personal workspace", "personal"),
  workspace(northwindWorkspaceId, northwind, "General"),
  workspace(betaWorkspaceId, beta, "Launch room"),
];
function grant(accountId: string, name: string, role: "owner" | "admin" | "member") {
  return {
    accountId,
    subjectId: "user:alex",
    role,
    permissions:
      role === "member"
        ? ["account:read"]
        : ["account:read", "account:admin", "workspace:create", "billing:read", "api_keys:manage"],
    metadata: { accountName: name },
  };
}

mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => ({
    resetSessionView,
    workspaces,
    clientConfig: { productAccessMode: "managed", auth: { mode: "managedSession" } },
    authSession: { user: { id: "alex", emailVerified: true } },
    managedSelfContext: {
      identity: { credentialGeneration: 1, managedUserId: "alex", subjectId: "user:alex" },
      memberships: [
        {
          id: "membership-acme",
          organizationId: acme,
          status: "active",
          personalWorkspaceId,
        },
      ],
    },
    client: { getOrganizationAdministrationOverview: async () => null },
    accessContext: {
      mode: "managed",
      subjectId: "user:alex",
      defaultAccountId: acme,
      accountGrants: [
        grant(acme, "Acme Robotics", acmeRole),
        grant(northwind, "Northwind Labs", "owner"),
        grant(beta, "Beta Partners", "member"),
      ],
      workspaceGrants: [{ workspaceId, accountId: acme, permissions: workspacePermissions }],
    },
  }),
}));

const { defaultParseSearch } = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
  defaultParseSearch,
  Link: ({
    children,
    to,
    params,
    search,
    state,
    ...props
  }: {
    children?: ReactNode;
    to: string;
    params?: { workspaceId?: string; sessionId?: string };
    search?: unknown;
    state?: { restoredSessionId?: string };
  }) =>
    createElement(
      "a",
      {
        ...props,
        href: to
          .replace("$workspaceId", params?.workspaceId ?? "")
          .replace("$sessionId", params?.sessionId ?? ""),
        "data-restored-session": state?.restoredSessionId,
        "data-search":
          typeof search === "function"
            ? JSON.stringify((search as (current: unknown) => unknown)(linkCurrentSearch))
            : undefined,
      },
      children,
    ),
  useNavigate: () => navigate,
  useRouter: () => ({ state: { location: { pathname: "/", search: {} } } }),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { search: routerSearch } }),
}));

mock.module("@/components/rail/workspace-paused-banner", () => ({
  WorkspacePausedBanner: () => createElement("p", null, "Paused banner"),
}));

GlobalRegistrator.register();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const {
  WorkspaceManagementShell,
  settingsPageId,
  workspaceManagementLocation,
  workspaceSettingsSectionFromSearch,
} = await import("./workspace-settings-shell");
const { useSettingsPlaceLabel, useSettingsPlaceTabs } = await import("./settings-places");
const { rememberPageBeforeSettings } = await import("@/lib/settings-return");
const { forgetLastSessionId, lastSessionMemoryId } =
  await import("@opengeni/react/app/lib/last-session-memory");

const base = `/workspaces/${workspaceId}`;

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  navigate.mockClear();
  resetSessionView.mockClear();
  workspacePermissions = [];
  acmeRole = "owner";
  routerSearch = {};
  linkCurrentSearch = {};
  document.body.replaceChildren();
  window.sessionStorage.clear();
});

/** A page that draws its own header, as Insights and Machines do, showing its place's tabs. */
function PlaceTabsProbe() {
  return createElement(
    "div",
    { "data-probe": "", "data-place": useSettingsPlaceLabel() ?? "" },
    useSettingsPlaceTabs() ?? "no tabs",
  );
}

async function renderShell(
  location: WorkspaceManagementLocation,
  overrides: Partial<ComponentProps<typeof WorkspaceManagementShell>> = {},
  child: ReactNode = createElement("p", null, "Settings content"),
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        // Match the application-owned main landmark around the settings shell.
        "main",
        null,
        createElement(
          WorkspaceManagementShell,
          {
            workspaceId,
            organizationName: "Acme Robotics",
            location,
            ...overrides,
          } as ComponentProps<typeof WorkspaceManagementShell>,
          child,
        ),
      ),
    );
  });
  return {
    container,
    rail: () => container.querySelector<HTMLElement>('nav[aria-label="Settings"]')!,
    section: (id: string) =>
      container.querySelector<HTMLElement>(`[data-settings-section="${id}"]`),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function linkLabels(section: HTMLElement | null): string[] {
  return Array.from(section?.querySelectorAll("a") ?? []).map((link) => link.textContent ?? "");
}

async function openMenu(trigger: HTMLElement) {
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    await Promise.resolve();
  });
}

function menuItems(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'));
}

describe("settings rail", () => {
  test("shows workspace, organization and account pages in labeled sections of one rail", async () => {
    workspacePermissions = ["workspace:admin"];
    const view = await renderShell({ kind: "settings", section: null });
    try {
      const sections = Array.from(
        view.rail().querySelectorAll<HTMLElement>("[data-settings-section]"),
      ).map((section) => section.getAttribute("data-settings-section"));
      // Pages few people open sit under one collapsed Advanced at the end.
      expect(sections).toEqual(["workspace", "organization", "account", "advanced"]);

      // The one picker names the workspace and organization; headers name only the scope.
      const workspaceSection = view.section("workspace");
      expect(workspaceSection?.firstElementChild?.textContent).toBe("Workspace");
      expect(workspaceSection?.textContent).not.toContain("Design preview");
      // Usage holds Spend, Activity and Your usage; Machines holds Sandbox
      // environments: each is one row whose pages open as tabs.
      expect(linkLabels(workspaceSection)).toEqual([
        "General",
        "Who has access",
        "Usage",
        "Secrets",
        "Machines",
      ]);
      // The Usage row opens Spend.
      const usageRow = Array.from(workspaceSection?.querySelectorAll("a") ?? []).find(
        (link) => link.textContent === "Usage",
      );
      expect(usageRow?.getAttribute("href")).toBe(`${base}/insights`);
      expect(JSON.parse(usageRow?.getAttribute("data-search") ?? "null")).toEqual({});
      // The scope header is the only heading in a section: two unlabeled groups,
      // the workspace's settings and dashboards, then its runtime.
      for (const retired of ["Activity", "Runtime", "Workspace activity"]) {
        expect(workspaceSection?.textContent).not.toContain(retired);
      }
      expect(workspaceSection?.getAttribute("aria-label")).toBe("Workspace");
      expect(
        Array.from(workspaceSection!.querySelectorAll("ul")).map((list) => list.children.length),
      ).toEqual([3, 2]);

      const organizationSection = view.section("organization");
      expect(organizationSection?.firstElementChild?.textContent).toBe("Organization");
      expect(linkLabels(organizationSection)).toEqual([
        "General",
        "Members",
        "Workspaces",
        // Every model setting, each workspace's included, lives on Organization > Models.
        "Models",
        "Connectors",
        // Billing holds the organization's usage as a tab.
        "Billing",
      ]);
      expect(
        Array.from(organizationSection!.querySelectorAll("ul")).map((list) => list.children.length),
      ).toEqual([3, 3]);
      for (const link of Array.from(organizationSection!.querySelectorAll("a"))) {
        expect(link.getAttribute("href")).toBe(`${base}/organization`);
        expect(link.getAttribute("aria-label")).toContain("Acme Robotics organization settings");
      }

      // The same concept wears the same icon at every scope it appears in.
      const iconOf = (section: HTMLElement | null, label: string) =>
        Array.from(section?.querySelectorAll("a") ?? [])
          .find((link) => link.textContent === label)
          ?.querySelector("svg")
          ?.getAttribute("class")
          ?.split(" ")
          .find((name) => name.startsWith("lucide-") && name !== "lucide");
      const workspaceIcon = iconOf(workspaceSection, "General");
      expect(workspaceIcon).toBeDefined();
      expect(iconOf(organizationSection, "General")).toBe(workspaceIcon);
      // Who can use this workspace and everyone in the organization are
      // different lists: never the same name or icon in one rail.
      expect(iconOf(workspaceSection, "Who has access")).toBeDefined();
      expect(iconOf(organizationSection, "Members")).toBeDefined();
      expect(iconOf(workspaceSection, "Who has access")).not.toBe(
        iconOf(organizationSection, "Members"),
      );
      expect(view.rail().textContent).not.toContain("People");

      // Advanced is folded until opened, then lists its pages under their scope.
      const advanced = view.section("advanced")!;
      const toggle = advanced.querySelector("button")!;
      expect(toggle.textContent).toBe("Advanced");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(linkLabels(advanced)).toEqual([]);
      await act(async () => toggle.click());
      expect(linkLabels(advanced)).toEqual([
        "What agents can use",
        "Agent learning",
        "Cloud identities",
        "Developer",
        "Outside agents",
        "Security & data",
        "Developer",
        "Your logins and plans",
      ]);
      expect(advanced.textContent).toContain("Workspace");
      expect(advanced.textContent).toContain("Organization");
      expect(advanced.textContent).toContain("You");

      // You: Account opens outside any workspace; Preferences through this one.
      const you = view.section("account");
      expect(you?.firstElementChild?.textContent).toBe("You");
      expect(linkLabels(you)).toEqual(["Account", "Preferences"]);
      const accountLinks = Array.from(you?.querySelectorAll("a") ?? []);
      expect(accountLinks[0]?.getAttribute("href")).toBe("/settings/security");
      // The mocked Link drops search params; the route is this workspace's settings.
      expect(accountLinks[1]?.getAttribute("href")).toBe(`${base}/settings`);
      // This computer is only in the desktop app.
      expect(view.rail().textContent).not.toContain("This computer");
      // Retired names don't come back.
      for (const retired of [
        "Access",
        "Available here",
        "My things",
        "Insights",
        "Connected tools",
        "Connected agents",
        "Organization identity",
        "Sandbox environments",
      ]) {
        expect(view.rail().textContent).not.toContain(retired);
      }
      // No separate jump out to an organization shell any more.
      expect(view.rail().textContent).not.toContain("Organization settings for");
      for (const label of ["Memory", "Danger zone", "Capabilities"]) {
        expect(view.rail().textContent).not.toContain(label);
      }
      // Members is the organization's page only.
      expect(workspaceSection?.textContent).not.toContain("Members");
    } finally {
      await view.unmount();
    }
  });

  test("lists only the organization pages a member can use", async () => {
    acmeRole = "member";
    workspacePermissions = ["sessions:create"];
    const view = await renderShell({ kind: "settings", section: null });
    try {
      // Models shows a member their own Personal workspace's model settings.
      expect(linkLabels(view.section("organization"))).toEqual([
        // Members lists everyone by name only; General (renaming) is for admins.
        "Members",
        "Models",
      ]);
      // A member's two pages stay one group.
      expect(view.section("organization")!.querySelectorAll("ul")).toHaveLength(1);
      // Every member connects their own coding agents; those and Security & data sit under Advanced.
      await act(async () => view.section("advanced")!.querySelector("button")!.click());
      expect(linkLabels(view.section("advanced"))).toEqual(
        expect.arrayContaining(["Outside agents", "Security & data"]),
      );
      // Cloud identities are for workspace admins.
      expect(linkLabels(view.section("advanced"))).not.toContain("Cloud identities");
      // Usage is open to a member: their own usage. Spend and Activity need workspace admin.
      expect(linkLabels(view.section("workspace"))).toContain("Usage");
      expect(view.rail().textContent).not.toContain("Spend");
      // So the Usage row opens Your usage.
      const usageRow = Array.from(view.section("workspace")?.querySelectorAll("a") ?? []).find(
        (link) => link.textContent === "Usage",
      );
      expect(usageRow?.getAttribute("href")).toBe(`${base}/settings`);
    } finally {
      await view.unmount();
    }
  });

  test("an organization page is current in the same rail, and the page draws its own header", async () => {
    const view = await renderShell({ kind: "organization", section: "people" });
    try {
      const current = view.rail().querySelector('a[aria-current="page"]');
      expect(current?.textContent).toBe("Members");
      expect(view.section("organization")?.contains(current)).toBe(true);
      const content = view.container.querySelector('section[aria-label="Members"]');
      expect(content).not.toBeNull();
      expect(content?.querySelector("h1")).toBeNull();
      expect(content?.textContent).toContain("Settings content");
      // Workspace state belongs to workspace pages.
      expect(view.container.textContent).not.toContain("Paused banner");
      const back = Array.from(view.rail().querySelectorAll("a")).find(
        (link) => link.textContent === "Back to sessions",
      );
      expect(back?.getAttribute("href")).toBe(`${base}/sessions`);
    } finally {
      await view.unmount();
    }
  });

  test("the back link returns to the page settings were opened from", async () => {
    // The last chat in the tab is another one than the page left for settings.
    window.sessionStorage.setItem(lastSessionMemoryId("user:alex", workspaceId), "older-chat");
    const backLink = async (from: string) => {
      rememberPageBeforeSettings(
        "user:alex",
        { pathname: from, searchStr: "" },
        { pathname: `${base}/settings`, searchStr: "" },
      );
      const view = await renderShell({ kind: "organization", section: "people" });
      try {
        const link = Array.from(view.rail().querySelectorAll("a")).find((each) =>
          each.textContent?.startsWith("Back"),
        );
        return [
          link?.textContent,
          link?.getAttribute("href"),
          link?.getAttribute("data-restored-session") ?? null,
        ];
      } finally {
        await view.unmount();
      }
    };
    expect(await backLink(`${base}/sessions/newer-chat`)).toEqual([
      "Back to sessions",
      `${base}/sessions/newer-chat`,
      "newer-chat",
    ]);
    expect(await backLink(`${base}/inbox`)).toEqual(["Back", `${base}/inbox`, null]);
    // After switching workspace in settings, back goes to the chosen workspace's sessions.
    expect(await backLink(`/workspaces/${northwindWorkspaceId}/inbox`)).toEqual([
      "Back to sessions",
      `${base}/sessions/older-chat`,
      "older-chat",
    ]);
  });

  test("Back to sessions reopens the session last open in this workspace", async () => {
    const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    window.sessionStorage.setItem(lastSessionMemoryId("user:alex", workspaceId), sessionId);
    // Another person's or workspace's memory never leaks into this rail.
    window.sessionStorage.setItem(lastSessionMemoryId("user:sam", workspaceId), "other-person");
    window.sessionStorage.setItem(
      lastSessionMemoryId("user:alex", northwindWorkspaceId),
      "other-workspace",
    );
    const backLinks = (view: Awaited<ReturnType<typeof renderShell>>) =>
      Array.from(view.container.querySelectorAll("a")).filter(
        (link) =>
          link.textContent === "Back to sessions" ||
          link.getAttribute("aria-label") === "Back to sessions",
      );
    const remembered = await renderShell({ kind: "settings", section: "general" });
    try {
      const back = backLinks(remembered);
      expect(back.length).toBeGreaterThan(0);
      for (const link of back) {
        expect(link.getAttribute("href")).toBe(`${base}/sessions/${sessionId}`);
        // Marks the restore, so a session that is gone returns to sessions.
        expect(link.getAttribute("data-restored-session")).toBe(sessionId);
      }
      // "Opengeni home" stays an explicit new session.
      const home = remembered.container.querySelector('a[aria-label="Opengeni home"]');
      expect(home?.getAttribute("href")).toBe(`${base}/sessions`);
    } finally {
      await remembered.unmount();
    }

    // After the new-session page forgets it, Back opens a new session again.
    forgetLastSessionId(lastSessionMemoryId("user:alex", workspaceId));
    const forgotten = await renderShell({ kind: "settings", section: "general" });
    try {
      for (const link of backLinks(forgotten)) {
        expect(link.getAttribute("href")).toBe(`${base}/sessions`);
        expect(link.hasAttribute("data-restored-session")).toBe(false);
      }
    } finally {
      await forgotten.unmount();
    }
  });

  test("Agent learning is a workspace settings page: current in the rail, with its own header", async () => {
    const view = await renderShell({ kind: "settings", section: "learning" });
    try {
      // A page under Advanced shows Advanced open, with the page current.
      const current = view.rail().querySelector('a[aria-current="page"]');
      expect(current?.textContent).toBe("Agent learning");
      expect(view.section("advanced")?.contains(current)).toBe(true);
      expect(view.container.querySelector("h1")?.textContent).toBe("Agent learning");
      expect(view.container.textContent).toContain(
        "What agents can change on their own, and what waits for your OK.",
      );
      expect(view.container.textContent).toContain("Settings content");
    } finally {
      await view.unmount();
    }
  });

  test("a Personal workspace keeps Agent learning in its rail, for your private-chat modes", async () => {
    const view = await renderShell(
      { kind: "settings", section: "learning" },
      { workspaceId: personalWorkspaceId },
    );
    try {
      const labels = linkLabels(view.section("advanced"));
      expect(labels).toContain("Agent learning");
      expect(labels).not.toContain("API keys");
      expect(labels).not.toContain("Cloud identities");
      expect(view.rail().querySelector('a[aria-current="page"]')?.textContent).toBe(
        "Agent learning",
      );
    } finally {
      await view.unmount();
    }
  });

  test("a page this person can't use falls back to the first organization page they can", async () => {
    acmeRole = "member";
    const view = await renderShell({ kind: "organization", section: "workspaces" });
    try {
      expect(view.rail().querySelector('a[aria-current="page"]')?.textContent).toBe("Members");
    } finally {
      await view.unmount();
    }
  });

  test("one picker at the top of the rail: the main rail's workspace picker, no per-section switchers", async () => {
    const view = await renderShell({ kind: "settings", section: "models" });
    try {
      const pickers = view.rail().querySelectorAll('button[aria-haspopup="menu"]');
      expect(pickers).toHaveLength(1);
      const picker = pickers[0] as HTMLElement;
      expect(picker.closest("[data-settings-section]")).toBeNull();
      expect(picker.getAttribute("aria-label")).toBe(
        "Workspace: Design preview, in Acme Robotics. Switch workspace or organization",
      );
      await openMenu(picker);
      const labels = menuItems().map((item) => item.textContent ?? "");
      expect(labels.some((label) => label.includes("Design preview"))).toBe(true);
      // Every workspace open to the person, grouped by organization (#5508).
      expect(
        Array.from(
          document.body.querySelectorAll('[role="group"][aria-label^="Workspaces in"]'),
        ).map((group) => group.getAttribute("aria-label")),
      ).toEqual([
        "Workspaces in Acme Robotics",
        "Workspaces in Beta Partners",
        "Workspaces in Northwind Labs",
      ]);
      expect(labels.some((label) => label.includes("Launch room"))).toBe(true);
      // Admins get the one quiet "New workspace" row; everyone else does not (see the picker tests).
      expect(labels.filter((label) => label.startsWith("New workspace"))).toHaveLength(1);
      expect(labels).not.toContain("Organization settings");
      // Organizations are headings now, not rows that pick a workspace for you.
      expect(labels).not.toContain("Beta Partners");
      expect(labels).not.toContain("Northwind Labs");
      // Switching workspace keeps the settings page.
      await act(async () =>
        menuItems()
          .find((item) => item.textContent?.includes("Personal workspace"))!
          .click(),
      );
      expect(resetSessionView).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith({
        to: "/workspaces/$workspaceId/settings",
        params: { workspaceId: personalWorkspaceId },
        search: { section: "models" },
      });
    } finally {
      await view.unmount();
    }
  });

  test("picking a workspace in another organization keeps the organization page", async () => {
    const view = await renderShell({ kind: "organization", section: "people" });
    try {
      await openMenu(view.rail().querySelector<HTMLElement>('button[aria-haspopup="menu"]')!);
      await act(async () =>
        Array.from(
          document.body
            .querySelector('[role="group"][aria-label="Workspaces in Northwind Labs"]')!
            .querySelectorAll<HTMLElement>('[role="menuitem"]'),
        )
          .find((item) => item.textContent?.includes("General"))!
          .click(),
      );
      expect(navigate).toHaveBeenCalledWith({
        to: "/workspaces/$workspaceId/organization",
        params: { workspaceId: northwindWorkspaceId },
        search: { section: "people" },
      });
    } finally {
      await view.unmount();
    }
  });

  test("another organization's personal workspace opens directly, whatever was last used there", async () => {
    // The picker lists the workspace itself now (#5508), so a remembered workspace
    // in that organization no longer decides where the pick lands.
    localStorage.setItem(
      "og.workspace.navigation.organizations:v1:user%3Aalex",
      JSON.stringify({ [northwind]: northwindWorkspaceId }),
    );
    const view = await renderShell({ kind: "organization", section: "people" });
    try {
      await openMenu(view.rail().querySelector<HTMLElement>('button[aria-haspopup="menu"]')!);
      await act(async () =>
        Array.from(
          document.body
            .querySelector('[role="group"][aria-label="Workspaces in Northwind Labs"]')!
            .querySelectorAll<HTMLElement>('[role="menuitem"]'),
        )
          .find((item) => item.textContent?.includes("Personal workspace"))!
          .click(),
      );
      expect(navigate).toHaveBeenCalledWith({
        to: "/workspaces/$workspaceId/organization",
        params: { workspaceId: northwindPersonalId },
        search: { section: "people" },
      });
    } finally {
      localStorage.clear();
      await view.unmount();
    }
  });

  test("settings, the Insights dashboard, runtime pages and organization pages open in settings mode", () => {
    expect(workspaceManagementLocation(`${base}/settings`, workspaceId, "api-keys")).toEqual({
      kind: "settings",
      section: "api-keys",
    });
    expect(workspaceManagementLocation(`${base}/settings`, workspaceId)).toEqual({
      kind: "settings",
      section: null,
    });
    expect(workspaceManagementLocation(`${base}/organization`, workspaceId, "people")).toEqual({
      kind: "organization",
      section: "people",
    });
    // Older organization section names land on the page that holds them now.
    expect(workspaceManagementLocation(`${base}/organization`, workspaceId, "overview")).toEqual({
      kind: "organization",
      section: "general",
    });
    expect(workspaceManagementLocation(`${base}/organization`, workspaceId)).toEqual({
      kind: "organization",
      section: null,
    });
    for (const route of ["insights", "secrets", "rigs", "machines"]) {
      expect(workspaceManagementLocation(`${base}/${route}`, workspaceId)).not.toBeNull();
    }
    expect(workspaceManagementLocation(`${base}/rigs/rig-123`, workspaceId)).toEqual({
      kind: "page",
      target: "/workspaces/$workspaceId/rigs",
    });
    for (const route of [
      "memory",
      "sessions",
      "plugins",
      "documents",
      "state",
      "schedules",
      "artifacts",
      "rigs-archive",
      "organization-archive",
    ]) {
      expect(workspaceManagementLocation(`${base}/${route}`, workspaceId)).toBeNull();
    }
  });

  test("maps older sections to the page that holds them now", () => {
    expect(workspaceSettingsSectionFromSearch(undefined)).toBeNull();
    expect(workspaceSettingsSectionFromSearch("permissions")).toBeNull();
    expect(workspaceSettingsSectionFromSearch("models")).toBe("models");
    expect(workspaceSettingsSectionFromSearch("members")).toBe("access");
    expect(workspaceSettingsSectionFromSearch("danger")).toBe("general");
    expect(workspaceSettingsSectionFromSearch("learning")).toBe("learning");
  });

  test("an organization admin without workspace access sees General and Access only", async () => {
    const managed = "66666666-6666-4666-8666-666666666666";
    const rendered = await renderShell(
      { kind: "settings", section: null },
      {
        workspaceId: managed,
        organizationManagementOnly: true,
        organizationId: acme,
        organizationSettingsWorkspaceId: workspaceId,
        workspaceName: "Managed without content access",
      },
    );
    try {
      // No picker for a workspace you can't open: the headers name it and its organization.
      expect(rendered.rail().querySelector('button[aria-haspopup="menu"]')).toBeNull();
      const workspaceSection = rendered.section("workspace");
      expect(workspaceSection?.textContent).toContain("Managed without content access");
      expect(linkLabels(workspaceSection)).toEqual(["General", "Who has access"]);
      for (const link of Array.from(workspaceSection!.querySelectorAll("a"))) {
        expect(link.getAttribute("href")).toBe(`/workspaces/${managed}/settings`);
      }
      // Organization pages open through an accessible workspace of the same organization.
      const organizationSection = rendered.section("organization");
      expect(organizationSection?.textContent).toContain("Acme Robotics");
      expect(organizationSection?.querySelector("a")?.getAttribute("href")).toBe(
        `${base}/organization`,
      );
      expect(rendered.rail().textContent).not.toContain("API keys");
      expect(rendered.rail().textContent).not.toContain("Secrets");
      // Without the workspace's What agents can use, the organization's Shared keeps its own row.
      expect(linkLabels(organizationSection)).toContain("What agents can use");
    } finally {
      await rendered.unmount();
    }
  });

  test("Insights keeps the settings rail, with Usage current and a way back to sessions", async () => {
    workspacePermissions = ["workspace:admin"];
    const view = await renderShell({ kind: "page", target: "/workspaces/$workspaceId/insights" });
    try {
      const rail = view.rail();
      expect(rail).not.toBeNull();
      expect(rail.querySelector('a[aria-current="page"]')?.textContent).toBe("Usage");
      const back = Array.from(rail.querySelectorAll("a")).find(
        (link) => link.textContent === "Back to sessions",
      );
      expect(back?.getAttribute("href")).toBe(`${base}/sessions`);
      // The dashboard brings its own page; the shell adds no settings header.
      const content = view.container.querySelector('section[aria-label="Usage"]');
      expect(content).not.toBeNull();
      expect(content?.querySelector("h1")).toBeNull();
      expect(content?.textContent).toContain("Settings content");
      expect(content?.contains(rail)).toBe(false);
      expect(content?.closest("main")).not.toBeNull();
      expect(view.container.querySelectorAll('main, [role="main"]').length).toBe(1);
    } finally {
      await view.unmount();
    }
  });
  test("a place's tabs: the rail marks the place, the page shows its tabs with the open one current", async () => {
    workspacePermissions = ["workspace:admin"];
    routerSearch = { view: "activity" };
    const view = await renderShell(
      { kind: "page", target: "/workspaces/$workspaceId/insights" },
      {},
      createElement(PlaceTabsProbe),
    );
    try {
      expect(view.rail().querySelector('a[aria-current="page"]')?.textContent).toBe("Usage");
      const tabs = view.container.querySelector<HTMLElement>(
        '[data-probe] nav[aria-label="Usage"]',
      );
      expect(linkLabels(tabs)).toEqual(["Spend", "Activity", "Your usage"]);
      expect(tabs?.querySelector('[aria-current="page"]')?.textContent).toBe("Activity");
    } finally {
      await view.unmount();
    }
  });

  test("every moved page opens under its new place, with a tab for it", async () => {
    workspacePermissions = ["workspace:admin"];
    const cases: [WorkspaceManagementLocation, string, string][] = [
      [{ kind: "page", target: "/workspaces/$workspaceId/insights" }, "Usage", "Spend"],
      // An explicit link to Your usage still opens it, under Usage.
      [{ kind: "settings", section: "usage" }, "Usage", "Your usage"],
      [
        { kind: "page", target: "/workspaces/$workspaceId/rigs" },
        "Machines",
        "Sandbox environments",
      ],
      [{ kind: "settings", section: "api-keys" }, "Developer", "API keys"],
      [{ kind: "organization", section: "insights" }, "Billing", "Usage"],
      [{ kind: "organization", section: "shared" }, "What agents can use", "Organization"],
    ];
    for (const [location, row, tab] of cases) {
      const view = await renderShell(location, {}, createElement(PlaceTabsProbe));
      try {
        expect(view.rail().querySelector('a[aria-current="page"]')?.textContent).toBe(row);
        // Settings pages get the tabs in the shell's header; the others from the provider.
        const current = view.container.querySelector(
          `nav[aria-label="${row}"] [aria-current="page"]`,
        );
        expect(current?.textContent).toBe(tab);
        // Pages that draw their own header are headed by the place on every tab.
        expect(view.container.querySelector("[data-probe]")?.getAttribute("data-place")).toBe(row);
      } finally {
        await view.unmount();
      }
    }
  });

  test("the identity, Preferences and Your logins and plans are current where they live now", async () => {
    const cases: [WorkspaceManagementLocation, string][] = [
      [{ kind: "organization", section: "identity" }, "General"],
      [{ kind: "settings", section: "preferences" }, "Preferences"],
      [{ kind: "settings", section: "mine" }, "Your logins and plans"],
    ];
    for (const [location, label] of cases) {
      const view = await renderShell(location);
      try {
        expect(view.rail().querySelector('a[aria-current="page"]')?.textContent).toBe(label);
      } finally {
        await view.unmount();
      }
    }
  });

  test("Activity is its own page id; This computer replaces Computer use", () => {
    const insights = { kind: "page", target: "/workspaces/$workspaceId/insights" } as const;
    expect(settingsPageId(insights, { view: "activity" })).toBe(
      "workspace:/workspaces/$workspaceId/insights?view=activity",
    );
    expect(settingsPageId(insights, {})).toBe("workspace:/workspaces/$workspaceId/insights");
    expect(workspaceManagementLocation(`${base}/this-computer`, workspaceId)).toEqual({
      kind: "page",
      target: "/workspaces/$workspaceId/this-computer",
    });
    // The old URL is still recognized (hosts may route it) and is This computer in the rail.
    const old = workspaceManagementLocation(`${base}/computer-use`, workspaceId);
    expect(old).toEqual({ kind: "page", target: "/workspaces/$workspaceId/computer-use" });
    expect(settingsPageId(old!, {})).toBe("account:this-computer");
  });
  test("Spend and Activity keep Insights' own selection, and nothing from other pages", async () => {
    workspacePermissions = ["workspace:admin"];
    const tabSearch = (view: Awaited<ReturnType<typeof renderShell>>, label: string) =>
      JSON.parse(
        Array.from(view.container.querySelectorAll('nav[aria-label="Usage"] a'))
          .find((link) => link.textContent === label)
          ?.getAttribute("data-search") ?? "null",
      );
    linkCurrentSearch = { range: "month", agent: "a1", from: "/x", fromLabel: "Billing" };
    const insights = await renderShell(
      { kind: "page", target: "/workspaces/$workspaceId/insights" },
      {},
      createElement(PlaceTabsProbe),
    );
    try {
      expect(tabSearch(insights, "Activity")).toEqual({ ...linkCurrentSearch, view: "activity" });
    } finally {
      await insights.unmount();
    }
    // Organization › Agents uses `agent` and `from` too; Spend must not pick them up.
    linkCurrentSearch = { section: "usage", agent: "a1", from: "/x", fromLabel: "Agents" };
    const usage = await renderShell({ kind: "settings", section: "usage" });
    try {
      expect(tabSearch(usage, "Spend")).toEqual({});
      expect(tabSearch(usage, "Activity")).toEqual({ view: "activity" });
    } finally {
      await usage.unmount();
    }
  });

  test("settings search finds Usage (it opens Spend) and Your usage, each by its own name", async () => {
    workspacePermissions = ["workspace:admin"];
    const search = async (view: Awaited<ReturnType<typeof renderShell>>, value: string) => {
      await act(async () => {
        const input = view.container.querySelector<HTMLInputElement>(
          'input[placeholder="Search settings"]',
        )!;
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(
          input,
          value,
        );
        // React's change handler, as the sidebar tests drive it in this DOM.
        const propsKey = Object.keys(input).find((name) => name.startsWith("__reactProps$"));
        const props = propsKey
          ? (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey]
          : undefined;
        props?.onChange?.({ target: input });
        await Promise.resolve();
      });
      return Array.from(
        view.container.querySelectorAll<HTMLAnchorElement>("[data-settings-search-result]"),
      )
        .filter((result) => result.textContent?.includes("Workspace"))
        .map((result) => ({
          label: result.querySelector("span.truncate")?.textContent,
          href: result.getAttribute("href"),
        }));
    };
    const view = await renderShell({ kind: "settings", section: "general" });
    try {
      expect(await search(view, "your usage")).toEqual([
        { label: "Your usage", href: `${base}/settings` },
      ]);
      // Spend is the Usage row; the budget words find Your usage.
      expect((await search(view, "spend"))[0]).toEqual({
        label: "Usage",
        href: `${base}/insights`,
      });
      expect((await search(view, "spend")).map((result) => result.label)).not.toContain(
        "Your usage",
      );
      expect(await search(view, "budget")).toContainEqual({
        label: "Your usage",
        href: `${base}/settings`,
      });
    } finally {
      await view.unmount();
    }
    // A member has no Spend: their Usage row is Your usage, found by the same words.
    workspacePermissions = ["sessions:create"];
    const member = await renderShell({ kind: "settings", section: "general" });
    try {
      for (const word of ["spend", "cost", "budget"]) {
        expect(await search(member, word)).toContainEqual({
          label: "Usage",
          href: `${base}/settings`,
        });
      }
    } finally {
      await member.unmount();
    }
  });
});
