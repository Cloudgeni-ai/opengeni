import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";

type SettingsPageProps = { section?: string; cloud?: string; generalView?: string };

const pages: SettingsPageProps[] = [];
const lazyPages = await import("./lazy-pages");
const preloadable = (component: unknown) => Object.assign(component as object, { preload() {} });
mock.module("./root", () => ({ rootRoute: createRootRoute({ component: Outlet }) }));
mock.module("./lazy-pages", () => ({
  ...lazyPages,
  LazyWorkspaceShellRoute: preloadable(() => <Outlet />),
  LazyWorkspaceSettingsRoute: preloadable((props: SettingsPageProps) => {
    pages.push(props);
    return <p>Settings</p>;
  }),
}));
const { rootRoute } = await import("./root");
const { workspaceRoute, workspaceSettingsRoute } = await import("./workspace");

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
  mock.restore();
});

async function settingsPage(search: string): Promise<SettingsPageProps | undefined> {
  pages.length = 0;
  const router = createRouter({
    routeTree: rootRoute.addChildren([workspaceRoute.addChildren([workspaceSettingsRoute])]),
    history: createMemoryHistory({ initialEntries: [`/workspaces/ws/settings${search}`] }),
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    await router.load();
    root.render(<RouterProvider router={router as never} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const shown = pages.at(-1);
  await act(async () => root.unmount());
  return shown;
}

test("a settings link with an unknown section opens General, not a blank page", async () => {
  expect((await settingsPage("?section=secrets"))?.section).toBe("general");
});

test("a settings link with an unknown cloud opens the Cloud section itself", async () => {
  const page = await settingsPage("?section=cloud&cloud=zzz");
  expect(page?.section).toBe("cloud");
  expect(page?.cloud).toBeUndefined();
});

test("a known section and its view stay as linked", async () => {
  expect(await settingsPage("?section=cloud&cloud=aws")).toMatchObject({
    section: "cloud",
    cloud: "aws",
  });
  expect((await settingsPage("?view=meetings"))?.generalView).toBe("meetings");
});
