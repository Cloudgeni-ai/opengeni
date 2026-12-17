import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";

GlobalRegistrator.register({ url: "https://example.test" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const navigated: unknown[] = [];
const drawer: boolean[] = [];
mock.module("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#link">{children}</a>,
  useNavigate: () => (options: unknown) => {
    navigated.push(options);
  },
  useRouter: () => ({}),
  useRouterState: () => "/",
}));
mock.module("@opengeni/react/app/components/rail/rail-context", () => ({
  useRail: () => ({
    workspaceId: "workspace-1",
    setDrawerOpen: (open: boolean) => drawer.push(open),
  }),
}));

let archiveFails = false;
const sidebarStates: Array<[string, string, unknown]> = [];
const client: Record<string, unknown> = {
  updateSiteSidebarState: async (workspaceId: string, siteId: string, input: unknown) => {
    sidebarStates.push([workspaceId, siteId, input]);
    if (archiveFails) throw new Error("offline");
    return {};
  },
};
// Unset in most tests, like a host that passes no client config.
let clientConfig: { remoteImageFetch?: boolean } | undefined;
mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => ({ client, clientConfig }),
}));
type ToastOptions = { action?: { onClick: () => void } };
const toasts: Array<[string, string, ToastOptions | undefined]> = [];
mock.module("sonner", () => ({
  toast: {
    success: (title: string, options?: ToastOptions) => toasts.push(["success", title, options]),
    error: (title: string, options?: ToastOptions) => toasts.push(["error", title, options]),
  },
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  CustomizeRow,
  addBack,
  appsArchivedFromSidebar,
  restorable,
  restoreNavOrder,
  undoOfRemoval,
  useSidebarAppArchive,
} = await import("./sidebar-layout-section");
const { useLinkIcon } = await import("./sidebar-icons");

afterAll(() => GlobalRegistrator.unregister());

test("the Customize row closes the drawer and opens the Sidebar page", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<CustomizeRow />));
  const row = container.querySelector("button")!;
  expect(row.textContent).toBe("Customize");
  // Quiet until hovered, but always reachable by keyboard and on touch screens.
  expect(row.className).toContain("opacity-0");
  expect(row.className).toContain("focus-visible:opacity-100");
  expect(row.className).toContain("pointer-coarse:opacity-100");
  await act(async () => row.click());
  expect(drawer).toEqual([false]);
  expect(navigated).toEqual([
    { to: "/workspaces/$workspaceId/sidebar", params: { workspaceId: "workspace-1" } },
  ]);
  await act(async () => root.unmount());
});

test("Archive on a sidebar app hides it from the sidebar, with Undo, and says when it fails", async () => {
  const reloads: number[] = [];
  let archive: ((appId: string, label: string) => void) | undefined;
  function Probe() {
    archive = useSidebarAppArchive("workspace-1", () => reloads.push(1));
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<Probe />));
  const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

  archive!("APP-1", "Feedback board");
  // Counted as still in the sidebar until the Apps section reads it archived.
  expect(appsArchivedFromSidebar.has("app-1")).toBe(true);
  await flush();
  expect(sidebarStates).toEqual([["workspace-1", "APP-1", { archived: true }]]);
  expect(reloads).toHaveLength(1);
  const [kind, title, options] = toasts.at(-1)!;
  expect([kind, title]).toEqual(["success", "App archived"]);

  // Undo restores it in place.
  options!.action!.onClick();
  await flush();
  expect(sidebarStates.at(-1)).toEqual(["workspace-1", "APP-1", { archived: false }]);
  expect(appsArchivedFromSidebar.has("app-1")).toBe(false);
  expect(reloads).toHaveLength(2);

  archiveFails = true;
  archive!("app-2", "Releases");
  await flush();
  expect(appsArchivedFromSidebar.has("app-2")).toBe(false);
  expect(toasts.at(-1)?.slice(0, 2)).toEqual(["error", "Couldn't archive Releases."]);
  await act(async () => root.unmount());
});

test("a client without sidebar state offers no Archive", async () => {
  const saved = client["updateSiteSidebarState"];
  delete client["updateSiteSidebarState"];
  let archive: unknown = "unset";
  function Probe() {
    archive = useSidebarAppArchive("workspace-1", () => {});
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  expect(archive).toBeUndefined();
  await act(async () => root.unmount());
  client["updateSiteSidebarState"] = saved;
});

test("a link's site icon is not asked for where the deployment turned image fetching off", async () => {
  const asked: string[] = [];
  client["getSidebarLinkIcon"] = async (_workspaceId: string, url: string) => {
    asked.push(url);
    return null;
  };
  function Probe({ url }: { url: string }) {
    useLinkIcon("workspace-1", url, true);
    return null;
  }
  const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
  const root = createRoot(document.createElement("div"));
  try {
    clientConfig = { remoteImageFetch: false };
    await act(async () => root.render(<Probe url="https://off.example.com/docs" />));
    await settle();
    expect(asked).toEqual([]);
    // On (or a server that doesn't say), the icon is asked for as before.
    clientConfig = { remoteImageFetch: true };
    await act(async () => root.render(<Probe url="https://on.example.com/docs" />));
    await settle();
    clientConfig = {};
    await act(async () => root.render(<Probe url="https://older.example.com/docs" />));
    await settle();
    expect(asked).toEqual(["https://on.example.com/docs", "https://older.example.com/docs"]);
  } finally {
    clientConfig = undefined;
    delete client["getSidebarLinkIcon"];
    await act(async () => root.unmount());
  }
});

test("Undo rebuilds a person's own group with its links, and a list, as the add takes them", () => {
  const app = "11111111-1111-4111-8111-111111111111";
  expect(
    restorable({
      id: "my-team",
      origin: "personal",
      type: "group",
      label: "Team",
      collapsed: false,
      icon: "rocket",
      items: [
        {
          id: "my-docs",
          origin: "personal",
          type: "link",
          url: "https://docs.example.com",
          label: "Docs",
          iconUrl: null,
        },
        {
          id: "my-crm",
          origin: "personal",
          type: "app",
          appId: app,
          path: "/deals",
          label: "Deals",
          renamed: true,
        },
        { id: "my-ops", origin: "personal", type: "app", appId: app, path: null, label: "Ops" },
      ],
    } as never),
  ).toEqual({
    id: "my-team",
    type: "group",
    label: "Team",
    icon: "rocket",
    items: [
      { id: "my-docs", type: "link", url: "https://docs.example.com", label: "Docs" },
      // A renamed link keeps its own name; one that shows the app's title follows it.
      { id: "my-crm", type: "app", appId: app, path: "/deals", label: "Deals" },
      { id: "my-ops", type: "app", appId: app },
    ],
  });
  // A group with items this person can't open can't come back whole: no Undo.
  expect(
    restorable({
      id: "my-team",
      origin: "personal",
      type: "group",
      label: "Team",
      collapsed: false,
      items: [],
      incomplete: true,
    }),
  ).toBeNull();
  expect(
    restorable({
      id: "my-recent",
      origin: "personal",
      type: "live_list",
      list: "recent_apps",
      label: "Recent",
      limit: 5,
      apps: [],
    }),
  ).toEqual({ id: "my-recent", type: "live_list", list: "recent_apps", label: "Recent", limit: 5 });
});

test("Undo puts an item back next to a neighbour that is still there", () => {
  const app = (id: string) => ({
    id,
    origin: "personal" as const,
    type: "app" as const,
    appId: "11111111-1111-4111-8111-111111111111",
    path: null,
    label: id,
  });
  const [a, b, c] = [app("my-a"), app("my-b"), app("my-c")];
  const undoA = addBack(a, [a, b, c])!;
  // b was removed after a: a goes back before c.
  expect(undoA([c])).toMatchObject({ op: "add", item: { id: "my-a" }, beforeId: "my-c" });
  // Nothing after it is left: after the nearest earlier one, else at the end.
  expect(addBack(c, [a, b, c])!([a])).toMatchObject({ afterId: "my-a" });
  expect(undoA([])).not.toHaveProperty("beforeId");
  expect(undoA([])).not.toHaveProperty("afterId");
});

test("Undo puts a link back among the entries in the order saved by then", () => {
  // The link sat above Apps; Meetings was pinned while its Undo waited.
  const before = ["new_session", "inbox", "agents", "item:crm", "apps"];
  const saved = ["new_session", "inbox", "agents", "apps", "meetings"];
  expect(restoreNavOrder(saved, before, "crm")).toEqual([
    {
      op: "options",
      navOrder: ["new_session", "inbox", "agents", "item:crm", "apps", "meetings"],
    },
  ]);
});

test("Undo puts an item back where it was when it went, after a move saved before it", () => {
  const link = (id: string) =>
    ({ id, origin: "personal", type: "link", url: "https://x.example.com", label: id }) as const;
  // C was last when Remove was clicked, but a move of it above A saved first.
  const whenRemoved = [link("c"), link("a"), link("b")];
  const undo = undoOfRemoval(link("c"), ["inbox", "item:c", "agents"], whenRemoved);
  expect(undo?.({ navOrder: ["inbox", "agents"] }, [link("a"), link("b")])).toEqual([
    {
      op: "add",
      item: { id: "c", type: "link", url: "https://x.example.com", label: "c" },
      beforeId: "a",
    },
    { op: "options", navOrder: ["inbox", "item:c", "agents"] },
  ]);
});
