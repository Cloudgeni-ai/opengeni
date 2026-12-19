import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

const rail = {
  workspaceId: "workspace-1",
  collapsed: false,
  isMobile: false,
  setDrawerOpen: mock((_open: boolean) => undefined),
};
let pathname = "/workspaces/workspace-1/sessions/session-1";

mock.module("@tanstack/react-router", () => ({
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname } }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  Link: ({ children, ...props }: { children: ReactNode }) => (
    <a href="#link" {...props}>
      {children}
    </a>
  ),
}));

mock.module("@opengeni/react/app/components/rail/rail-context", () => ({
  useRail: () => rail,
}));

mock.module("@opengeni/react/app/components/rail/session-list", () => ({
  CollapsedSessionsButton: () => null,
  SessionList: () => null,
  NewSessionLink: ({ children, ...props }: { children: ReactNode }) => (
    <a href="#new-session" {...props}>
      {children}
    </a>
  ),
}));

mock.module("@/components/rail/workspace-config-link", () => ({
  WorkspaceConfigLink: ({ item }: { item: { label: string } }) => (
    <a data-workspace-shortcut="true" href={`#${item.label.toLowerCase()}`}>
      {item.label}
    </a>
  ),
}));

mock.module("@/components/rail/inbox-link", () => ({
  InboxLink: () => <a href="#inbox">Inbox</a>,
}));

const client: Record<string, unknown> = { listKnowledgeEntries: async () => ({ entries: [] }) };
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => ({ client }) }));

GlobalRegistrator.register();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

await import("@/navigation-host");
const { PrimaryNavExtras, WorkspaceShortcutLinks } = await import("./primary-nav");
const { PrimaryNav: SharedPrimaryNav, SessionShellSlotsProvider } =
  await import("@opengeni/react/app/components/rail/rail-sections");
/** The rail's primary navigation as the web shell composes it. */
function PrimaryNav() {
  return (
    <SessionShellSlotsProvider
      slots={{ primaryNav: <PrimaryNavExtras />, primaryNavPlacesNewSession: true }}
    >
      <SharedPrimaryNav />
    </SessionShellSlotsProvider>
  );
}
const originalMatchMedia = window.matchMedia;
window.matchMedia = (query) => {
  const media = originalMatchMedia.call(window, query);
  Object.defineProperty(media, "matches", { get: () => window.innerHeight < 720 });
  return media;
};
// The shared shell owns the rail layout; the web shell fills its slots.
const railShell = await Bun.file(
  new URL(
    "../../../../../packages/react/src/app/components/rail/session-shell.tsx",
    import.meta.url,
  ),
).text();
const railHeader = await Bun.file(
  new URL(
    "../../../../../packages/react/src/app/components/rail/rail-sections.tsx",
    import.meta.url,
  ),
).text();
const railSurface = await Bun.file(
  new URL(
    "../../../../../packages/react/src/app/components/rail/rail-surface.tsx",
    import.meta.url,
  ),
).text();
const webRailShell = await Bun.file(new URL("./rail-shell.tsx", import.meta.url)).text();

describe("rail overflow boundaries", () => {
  test("contains scrolling session controls above a non-shrinking footer on the rail glow", () => {
    // The rail body sits on the shared rail surface, the clipped glow column.
    expect(railShell).toContain("<RailSurface data-rail>");
    expect(railSurface).toContain(
      "og-rail-glow isolate flex h-full min-h-0 flex-col overflow-hidden",
    );
    expect(railShell).toMatch(
      /data-rail-scroll-viewport\s+className="relative z-0 min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"/,
    );
    // The footer sits outside the clipped scroll viewport, so it stays
    // transparent and the glow runs to the rail's bottom edge.
    expect(railShell).toMatch(
      /data-rail-footer\s+className="relative z-10 shrink-0 border-t border-og-border"/,
    );
  });

  test("keeps one rail header in the scrolling list on every platform", () => {
    // The desktop app's window bar holds the window controls above the page,
    // so the rail reserves no row of its own for them.
    expect(railShell).not.toContain("data-rail-window-controls");
    expect(railShell).toMatch(/data-rail-scroll-viewport[\s\S]*?<RailHeader \/>/);
    expect(railShell).toContain("{rail.collapsed ? switcher : null}");
    expect(webRailShell).toContain("switcher: <SwitcherBlock />,");
  });
});

afterAll(() => {
  window.matchMedia = originalMatchMedia;
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.replaceChildren();
  window.localStorage.clear();
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  rail.collapsed = false;
  rail.isMobile = false;
  rail.workspaceId = "workspace-1";
  delete client.getSidebarLayout;
  pathname = "/workspaces/workspace-1/sessions/session-1";
  rail.setDrawerOpen.mockClear();
});

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return { container, root };
}

function shortcutLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-workspace-shortcut="true"]')].map(
    (link) => link.textContent ?? "",
  );
}

describe("session-first rail density", () => {
  test("shows the shortcuts with no folded group, ignoring the old compact choice", async () => {
    window.localStorage.setItem("opengeni.rail.nav", "false");
    window.localStorage.setItem("opengeni.rail.setup", "true");
    const rendered = await render(<PrimaryNav />);
    try {
      expect(rendered.container.textContent).not.toContain("For you");
      // Capabilities, Knowledge and Artifacts up front; Automations is a tab of
      // Capabilities, Meetings one of the Apps, and Get started not listed.
      expect(shortcutLabels(rendered.container)).toEqual([
        "Agents",
        "Apps",
        "Capabilities",
        "Knowledge",
        "Artifacts",
      ]);
      expect(rendered.container.textContent).not.toContain("Automations");
      expect(rendered.container.textContent).not.toContain("Meetings");
      expect(rendered.container.textContent).not.toContain("Get started");
      // No More (or Setup) group, even where it was left open.
      expect(rendered.container.textContent).not.toContain("More");
      expect(rendered.container.textContent).not.toContain("Setup");
      expect(rendered.container.querySelector("button[aria-expanded]")).toBeNull();
    } finally {
      window.localStorage.removeItem("opengeni.rail.setup");
      await act(async () => rendered.root.unmount());
    }
  });

  test("keeps workspace shortcuts out of the mobile Sessions section", async () => {
    rail.isMobile = true;
    const primary = await render(<PrimaryNav />);
    try {
      expect(primary.container.textContent).toContain("New session");
      expect(primary.container.querySelectorAll('[data-workspace-shortcut="true"]')).toHaveLength(
        0,
      );
      expect(primary.container.querySelector("button[aria-expanded]")).toBeNull();
    } finally {
      await act(async () => primary.root.unmount());
      primary.container.remove();
    }

    const workspace = await render(<WorkspaceShortcutLinks />);
    try {
      expect(workspace.container.querySelectorAll('[data-workspace-shortcut="true"]')).toHaveLength(
        5,
      );
      expect(workspace.container.querySelector("button[aria-expanded]")).toBeNull();
      expect(railShell).toMatch(
        /id=\{`\$\{mobileNavId\}-panel-workspace`\}[\s\S]*?\{mobileWorkspacePanel\}/,
      );
      expect(webRailShell).toMatch(
        /mobileWorkspacePanel: \([\s\S]*?<WorkspaceShortcutLinks className="px-2" \/>/,
      );
      expect(railHeader).toContain("{showSwitcher && !rail.collapsed ? switcher : null}");
    } finally {
      await act(async () => workspace.root.unmount());
      workspace.container.remove();
    }
  });

  test("keeps the shortcuts on short screens", async () => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    pathname = "/workspaces/workspace-1/plugins";
    const rendered = await render(<PrimaryNav />);
    try {
      expect(rendered.container.textContent).not.toContain("Less");
      expect(rendered.container.textContent).toContain("Capabilities");
      expect(rendered.container.textContent).not.toContain("Meetings");
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.container.remove();
    }
  });

  /** A sidebar layout with the person's own CRM app, and their rail order. */
  function layoutWith(navOrder: string[] | null, more: { navSetup?: string[] } = {}) {
    const options = { ...(navOrder ? { navOrder } : {}), ...more };
    return async () => ({
      items: [
        {
          id: "my-crm",
          origin: "personal",
          type: "app",
          appId: "4c52196e-3f59-4ba0-8b0e-b8b1dc168a45",
          path: null,
          label: "CRM",
        },
      ],
      hidden: [],
      personal: { available: true, revision: 1, customized: true, options },
      workspace: { revision: 1, canEdit: false },
      options,
    });
  }
  function entries(container: HTMLElement) {
    return [...container.querySelectorAll<HTMLElement>("[data-sidebar-entry]")].map(
      (entry) => entry.dataset.sidebarEntry,
    );
  }

  test("puts apps in the same list as the shortcuts, after them when never moved", async () => {
    rail.workspaceId = "workspace-layout-default";
    client.getSidebarLayout = layoutWith(null);
    const rendered = await render(<PrimaryNav />);
    try {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      const crm = rendered.container.querySelector('[data-sidebar-entry="item:my-crm"]');
      const agents = rendered.container.querySelector('[data-sidebar-entry="agents"]');
      expect(crm).not.toBeNull();
      // One list with the rail's own row gap, not a separate section below it.
      // Each row has its own drag wrapper; the wrappers share one list.
      const list = (row: Element) => row.parentElement!.parentElement!;
      expect(list(crm!)).toBe(list(agents!));
      expect(list(crm!).className).toContain("grid gap-0.5");
      expect(entries(rendered.container).at(-1)).toBe("item:my-crm");
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.container.remove();
    }
  });

  test("puts an app above Inbox when the person moved it there", async () => {
    rail.workspaceId = "workspace-layout-moved";
    client.getSidebarLayout = layoutWith(["new_session", "item:my-crm", "inbox", "agents"]);
    const rendered = await render(<PrimaryNav />);
    try {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      const order = entries(rendered.container);
      expect(order.indexOf("item:my-crm")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("item:my-crm")).toBeLessThan(order.indexOf("inbox"));
      expect(order.indexOf("item:my-crm")).toBeLessThan(order.indexOf("agents"));
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.container.remove();
    }
  });

  test("shows Meetings just after Apps once pinned, and what was under More at the top", async () => {
    rail.workspaceId = "workspace-layout-pinned";
    client.getSidebarLayout = layoutWith(
      ["new_session", "inbox", "agents", "apps", "meetings", "setup"],
      { navSetup: ["capabilities", "get_started"] },
    );
    const rendered = await render(<PrimaryNav />);
    try {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(shortcutLabels(rendered.container)).toEqual([
        "Agents",
        "Apps",
        "Meetings",
        "Capabilities",
        "Knowledge",
        "Artifacts",
      ]);
      expect(entries(rendered.container)).not.toContain("setup");
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.container.remove();
    }
  });
});
